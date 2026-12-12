// Standalone background core daemon: WebDAV mount + reverse SSH tunnel + local-exec bridge.
// Keeps Windows -> VPS live mounts and Windows local-exec available even when Claude Cage UI is closed.
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, execFile } from 'node:child_process';
import { startWinWebDavServer } from './win-webdav.mjs';
import { createLocalExecBridge } from './local-exec-bridge.mjs';
import { pinConnection, atomicSettings, readSettings } from './connection-policy.mjs';
import { parseMounts } from './collab/project-policy.mjs';
import { hasActiveJobs } from './exit-guard.mjs';
import { writeCollabStateSnapshot } from './collab/cage-auth-probe.mjs';
import { mountObservation, computeObservation, observation } from './collab/read-only.mjs';

const APP_DATA_DIR = process.env.CAGE_APP_DATA_DIR || path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), '.claude-cage'), 'ClaudeCage');
fs.mkdirSync(APP_DATA_DIR, { recursive: true });

const WEBDAV_PORT = Number(process.env.CAGE_WEBDAV_PORT || 18925);
const CTL_PORT = Number(process.env.CAGE_MOUNT_CTL_PORT || 18926);
const EXEC_PORT = Number(process.env.CAGE_EXEC_PORT || 18928);
const APP_CFG_FILE = path.join(APP_DATA_DIR, 'app-config.json');
const LIVE_MOUNTS_FILE = path.join(APP_DATA_DIR, 'live-mounts.json');
const TOKEN_FILE = path.join(APP_DATA_DIR, 'mount-daemon.token');
const STATE_FILE = path.join(APP_DATA_DIR, 'mount-daemon.json');
const connection = pinConnection(APP_CFG_FILE);
if (!connection.matches()) throw Error('连接配置不可用，后台未启动');

const WEBDAV_USER = 'cage';
const WEBDAV_PASS = crypto.randomBytes(18).toString('hex');
const STARTED_AT = new Date().toISOString();
const INSTANCE_ID = crypto.randomUUID();
const VERSION = JSON.parse(fs.readFileSync(new URL('./package.json', import.meta.url), 'utf8')).version;
const TTL_MS = 75000;
const MOUNT_SCRIPT = '/usr/local/bin/claude-win-mount.sh';

function loadOrCreateToken() {
  try {
    if (fs.existsSync(TOKEN_FILE)) {
      const existing = fs.readFileSync(TOKEN_FILE, 'utf8').trim();
      if (/^[a-f0-9]{32,128}$/i.test(existing)) return existing;
    }
  } catch {}
  const tok = crypto.randomBytes(24).toString('hex');
  fs.writeFileSync(TOKEN_FILE, tok + '\n', { mode: 0o600 });
  return tok;
}

const CTL_TOKEN = loadOrCreateToken();

function readJson(filePath, fallback) {
  try {
    if (fs.existsSync(filePath)) {
      return JSON.parse(fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, ''));
    }
  } catch {}
  return fallback;
}

function loadLiveMounts() {
  return parseMounts(readSettings(LIVE_MOUNTS_FILE));
}

function availableMounts() {
  if (shuttingDown || destructive || !connection.matches()) return [];
  try { return loadLiveMounts(); } catch { return []; }
}

function loadAppConfig() {
  return connection.matches() ? connection.config : {};
}

function sshBin() {
  return process.platform === 'win32'
    ? path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'OpenSSH', 'ssh.exe')
    : '/usr/bin/ssh';
}

function buildSshBaseArgs(cfg) {
  if (!connection.matches() || cfg !== connection.config || !cfg || cfg.connectionMode !== 'vps' || cfg.vmUser !== 'dev' || !cfg.vmIp || !cfg.sshKey) {
    throw new Error('ClaudeCage VPS 配置不可用');
  }
  return [
    '-o', 'BatchMode=yes',
    '-o', 'StrictHostKeyChecking=yes',
    '-o', 'UpdateHostKeys=no',
    '-o', 'IdentitiesOnly=yes',
    '-o', 'ForwardAgent=no',
    '-o', 'ConnectTimeout=8',
    '-i', cfg.sshKey,
    '-p', String(cfg.sshPort || 22),
    `dev@${cfg.vmIp}`,
  ];
}

function shellQuote(s) {
  return "'" + String(s).replace(/'/g, "'\\''") + "'";
}

function sshRun(cfg, remoteCmd, timeoutMs = 15000) {
  const args = ['-T', '-o', 'ClearAllForwardings=yes', ...buildSshBaseArgs(cfg), remoteCmd];
  return new Promise((resolve) => {
    execFile(sshBin(), args, { timeout: timeoutMs, windowsHide: true, maxBuffer: 2 * 1024 * 1024 }, (err, stdout, stderr) => {
      resolve({ ok: !err, code: err ? err.code : 0, stdout: String(stdout || ''), stderr: String(stderr || '') });
    });
  });
}

let tunnelProc = null;
let operation = '';
let destructive = false;
let davTransfers = 0;
let probeEpoch = 0;
let remoteMounted = null;
let checkedAt = 0;
let keepMounted = false;
let lastError = '';
let lastMountedAt = null;
let localExecStarted = false;
let localExecStartPromise = null;
let localExecReady = false;
let localExecCleaned = false;
let inFlightLexRefresh = null;
let shuttingDown = false;
let collabDisconnectedWritten = false;
let exiting = false;

const localExecBridge = createLocalExecBridge({
  appDataDir: APP_DATA_DIR,
  getConnMode: () => loadAppConfig().connectionMode || 'vmware',
  getSshBaseArgs: () => {
    try {
      return buildSshBaseArgs(loadAppConfig());
    } catch {
      return [];
    }
  },
  sshRun: (cmd, timeoutMs) => {
    try {
      return sshRun(loadAppConfig(), cmd, timeoutMs);
    } catch (err) {
      return Promise.resolve({ ok: false, code: -1, stdout: '', stderr: String(err?.message || err) });
    }
  },
  spawnSsh: (remoteCmd) => spawn(
    sshBin(),
    ['-T', '-o', 'ClearAllForwardings=yes', ...buildSshBaseArgs(loadAppConfig()), remoteCmd],
    { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] }
  ),
  getMounts: availableMounts,
  port: EXEC_PORT,
  disableTunnel: process.env.CAGE_EXEC_DISABLE_TUNNEL === '1',
});

function hasExplicitExecPort() {
  return Boolean(process.env.CAGE_EXEC_PORT && String(process.env.CAGE_EXEC_PORT).trim());
}

function canBindLocalExec() {
  return loadAppConfig().connectionMode === 'vps' || hasExplicitExecPort();
}

function shouldAutoStartLocalExecOnBoot() {
  if (process.env.CAGE_MOUNT_DAEMON_NO_EXEC === '1') return false;
  return canBindLocalExec();
}

async function ensureLocalExecStarted() {
  if (shuttingDown || localExecCleaned || !connection.matches()) return false;
  if (localExecStarted) return true;
  if (!shouldAutoStartLocalExecOnBoot()) return false;
  if (!localExecStartPromise) {
    localExecStartPromise = localExecBridge.start()
      .then((r) => {
        localExecStarted = !localExecCleaned && r?.ok === true;
        return localExecStarted;
      })
      .catch(() => false)
      .finally(() => {
        localExecStartPromise = null;
      });
  }
  return localExecStartPromise;
}

let compute = observation('compute','unknown');
function publishCollabState(lexReady = localExecReady) {
  if (shuttingDown) return;
  const health = mountHealth();
  if (!health.connectionMatches || localExecCleaned || lexReady === false && compute.state === 'ready') {
    compute = observation('compute','unknown');
  }
  writeCollabStateSnapshot(APP_DATA_DIR, {
    connected:health.connectionMatches, mountActive:health.mounted,
    mountInstanceId:INSTANCE_ID, mountExpiresAt:health.expiresAt,
    localExecReady:health.connectionMatches && Boolean(lexReady),
    localExecPort:localExecBridge.port, daemonPid:process.pid,
    readOnly:{schema:1, mount:mountObservation(health,connection.config.connectionMode), compute},
  });
}

function publishCollabDisconnected() {
  if (collabDisconnectedWritten) return;
  collabDisconnectedWritten = true;
  writeCollabStateSnapshot(APP_DATA_DIR, {
    connected:false, mountActive:false, localExecReady:false, daemonPid:null,
    mountExpiresAt:Date.now(), readOnly:{schema:1,mount:observation('mount','unknown'),compute:observation('compute','unknown')},
  },{owner:INSTANCE_ID});
}

let localExecCleanup;
function cleanupLocalExecOnce() {
  localExecCleaned = true;
  localExecReady = false;
  // Keep the control endpoint alive for logs, status and explicit retries.
  if (!localExecCleanup) {
    localExecCleanup = localExecBridge.cleanup()
      .catch(() => ({ ok: false, unknown: true, error: '无法确认算力任务退出' }))
      .then((result) => {
        if (!result.ok) localExecCleanup = null;
        return result;
      });
  }
  return localExecCleanup;
}

let computeEpoch = 0;
function observeCompute(st,epoch,passive = false) {
  if (shuttingDown || localExecCleaned || epoch !== computeEpoch) return;
  localExecReady = connection.matches() && st?.ok === true && st.ready === true;
  compute = computeObservation(st,{passive, previous:compute});
  publishCollabState();
}

async function refreshLocalExecReady({ live = false } = {}) {
  if (shuttingDown || localExecCleaned || !localExecStarted || !connection.matches()) return false;
  if (!inFlightLexRefresh || live) {
    const epoch = ++computeEpoch;
    const task = localExecBridge.getStatus({live})
      .then(st => { if (inFlightLexRefresh === task) observeCompute(st,epoch,!live); })
      .catch(() => { if (inFlightLexRefresh === task) observeCompute(null,epoch); })
      .finally(() => { if (inFlightLexRefresh === task) inFlightLexRefresh = null; });
    inFlightLexRefresh = task;
  }
  await inFlightLexRefresh;
  return localExecReady;
}

function isTunnelProcAlive() {
  return Boolean(tunnelProc && tunnelProc.exitCode === null && tunnelProc.signalCode == null && !tunnelProc.killed);
}

async function stopTunnel() {
  const proc = tunnelProc;
  if (!proc) return true;
  // kill() acknowledges signal delivery, not process exit. Keep the reference
  // on timeout so a retry cannot start another tunnel over the old one.
  if (proc.exitCode == null && proc.signalCode == null) {
    const exited = await new Promise(resolve => {
      const onExit = () => finish(true);
      const finish = ok => {
        clearTimeout(timer);
        proc.off('exit', onExit);
        resolve(ok);
      };
      const timer = setTimeout(() => finish(false), 2000);
      proc.once('exit', onExit);
      try {
        if (!proc.killed && !proc.kill()) finish(false);
      } catch { finish(false); }
    });
    if (!exited) return false;
  }
  if (tunnelProc === proc) tunnelProc = null;
  return !tunnelProc;
}

function mountHealth() {
  const now = Date.now();
  const tunnelUp = isTunnelProcAlive();
  const connectionMatches = connection.matches();
  const busy = Boolean(operation || shuttingDown || !connectionMatches);
  const fresh = checkedAt > 0 && checkedAt <= now && checkedAt + TTL_MS > now;
  const remote = fresh && !busy ? remoteMounted : null;
  const mounted = remote === true && tunnelUp && keepMounted;
  const uncertain = busy || (checkedAt && remote === null) || (remote === true && !mounted) || (keepMounted && remote === null);
  const state = mounted ? 'mounted' : uncertain ? 'unknown' : tunnelUp ? 'tunnel' : 'standby';
  return { version: VERSION, execPolicy:1, connectionMatches, instanceId: INSTANCE_ID, state, mounted, remoteMounted: remote, tunnelUp,
    busy, operation, unknown: state === 'unknown', checkedAt: checkedAt || null,
    expiresAt: fresh ? checkedAt + TTL_MS : now + 15000 };
}

function recordProbe(value) {
  remoteMounted = value;
  checkedAt = Date.now();
  return value;
}

async function probeMount(cfg) {
  const epoch = ++probeEpoch;
  let value = null;
  try {
    const st = await sshRun(cfg, MOUNT_SCRIPT + ' status', 6000);
    if (st.ok && st.stdout.trim() === 'MOUNTED') value = true;
    if (st.ok && st.stdout.trim() === 'UNMOUNTED') value = false;
  } catch {}
  if (epoch !== probeEpoch) return null;
  return recordProbe(value);
}

function failure(error, status = 503) {
  return { ok: false, status, error, unknown: status === 503, mounted: false, pid: process.pid };
}

function jobsBusy() {
  return hasActiveJobs(localExecBridge.listJobs());
}

async function guardDestructive(cfg) {
  if (davTransfers) return failure('有文件正在传输，请稍后操作', 409);
  destructive = true;
  if (jobsBusy()) return failure('有执行任务或状态未知，拒绝操作', 409);
  if (cfg?.connectionMode === 'vmware' && !keepMounted && !tunnelProc && !loadLiveMounts().length) return { ok: true };
  if (cfg?.connectionMode !== 'vps') return failure('无法确认 VPS 配置和席位，请复查');
  let seat, snapshot;
  try {
    const result = await sshRun(cfg, '/usr/local/libexec/claude-cage-seat status', 6000);
    if (result.ok && result.stdout.length <= 4096) {
      snapshot = result.stdout.trim();
      seat = JSON.parse(snapshot);
    }
  } catch {}
  const keys = ['anyBusy', 'collabBusy', 'ptyClaudeBusy', 'desktopRunning', 'desktopStarting', 'strayClaudeRunning', 'localVmActive'];
  if (davTransfers) return failure('有文件正在传输，请稍后操作', 409);
  if (keys.some(key => seat?.[key] === true) || jobsBusy()) return failure('席位被占用或有执行任务，拒绝操作', 409);
  if (keys.some(key => seat?.[key] !== false) || seat.unknown || seat.error || seat.resultUnknown ||
      (seat.ok !== undefined && seat.ok !== true) || (seat.holder && !['idle','none'].includes(seat.holder)) ||
      [seat.desktopPids,seat.claudeCliPids].some(p => p !== undefined && (!Array.isArray(p) || p.length))) return failure('无法确认席位空闲，请复查');
  return { ok: true, snapshot };
}

function seatLockedCommand(snapshot, command) {
  // Revalidate the exact idle snapshot under the seat coordinator's lock. The
  // flock parent owns the lock; -o prevents rclone inheriting it after mount.
  const gate = 'seat=$(/usr/local/libexec/claude-cage-seat status) && [ "$seat" = "$1" ] || exit 1; shift; exec "$@"';
  return `flock -n -o /run/claude-cage/transition.lock sh -c ${shellQuote(gate)} sh ${shellQuote(snapshot)} ${command}`;
}

async function runOperation(name, work) {
  if (!connection.matches()) return failure('连接身份变化，拒绝操作',409);
  if (operation || shuttingDown) return failure('后台操作中，请稍后复查', 409);
  operation = name;
  ++probeEpoch;
  publishCollabState();
  try {
    const result = await work();
    return connection.matches() ? result : failure('连接已变化，请复查');
  } catch {
    recordProbe(null);
    return failure('后台操作未确认，请复查');
  } finally {
    destructive = false;
    operation = '';
    publishCollabState();
  }
}

async function ensureMountImpl({ reuse = false } = {}) {
  const mounts = loadLiveMounts();
  if (mounts.length === 0) {
    if (keepMounted || tunnelProc || remoteMounted === true) return failure('原挂载未确认卸载，请先核对');
    keepMounted = false;
    return { ok: true, mounted: false, mounts: [], pid: process.pid };
  }
  const cfg = loadAppConfig();
  if (cfg.connectionMode !== 'vps') {
    return { ok: false, mounted: false, error: '当前不是 VPS 模式', mounts, pid: process.pid };
  }

  const tunnelCheck = `ports=$(ss -H -ltn) || exit 1; printf '%s\\n' "$ports" | grep -Fq '127.0.0.1:${WEBDAV_PORT} ' && echo UP || echo DOWN`;
  const chkTunnel = await sshRun(cfg, tunnelCheck, 6000);
  if (!chkTunnel.ok || !['UP', 'DOWN'].includes(chkTunnel.stdout.trim())) {
    recordProbe(null);
    return failure('隧道探测失败，请复查');
  }
  if (chkTunnel.stdout.trim() === 'UP' && !isTunnelProcAlive()) return failure('远端端口被占用，请复查实例', 409);
  if (reuse && keepMounted && chkTunnel.stdout.trim() === 'UP' && isTunnelProcAlive()) {
    const st = await probeMount(cfg);
    if (st === null) return failure('挂载探测失败，请复查');
    if (st) {
      const refresh = await sshRun(cfg, MOUNT_SCRIPT + ' refresh', 6000);
      if (!refresh.ok || refresh.stdout.trim() !== 'REFRESHED' || !isTunnelProcAlive() || await probeMount(cfg) !== true || !isTunnelProcAlive()) {
        recordProbe(null);
        return failure('挂载刷新失败，请复查');
      }
      lastError = '';
      return { ok: true, mounted: true, mounts, pid: process.pid };
    }
  }

  // The remote mount command unmounts first, even during watchdog reconnects.
  let guard = await guardDestructive(cfg);
  if (!guard.ok) return guard;
  recordProbe(null);
  if (chkTunnel.stdout.trim() !== 'UP' || !isTunnelProcAlive()) {
    if (!await stopTunnel()) return failure('原隧道退出未确认，拒绝重复启动，请复查');
    const baseArgs = buildSshBaseArgs(cfg);
    tunnelProc = spawn(sshBin(), [
      '-N',
      '-o', 'ExitOnForwardFailure=yes',
      '-o', 'ServerAliveInterval=20',
      '-o', 'ServerAliveCountMax=3',
      '-R', `127.0.0.1:${WEBDAV_PORT}:127.0.0.1:${WEBDAV_PORT}`,
      ...baseArgs,
    ], { windowsHide: true, stdio: 'ignore' });
    const procRef = tunnelProc;
    const closed = () => {
      if (tunnelProc === procRef) {
        tunnelProc = null;
        ++probeEpoch;
        recordProbe(null);
        publishCollabState();
      }
    };
    // A failed kill also emits 'error'; only close proves the child is gone.
    procRef.once('close', closed);
    procRef.on('error', () => {
      if (tunnelProc === procRef) {
        ++probeEpoch;
        recordProbe(null);
        publishCollabState();
      }
    });
    let connected = false;
    const deadline = Date.now() + 9000;
    for (let i = 0; i < 20 && Date.now() < deadline; i++) {
      await new Promise((r) => setTimeout(r, 250));
      if (!isTunnelProcAlive()) break;
      const c = await sshRun(cfg, tunnelCheck, 4000);
      if (c.ok && c.stdout.trim() === 'UP') { connected = true; break; }
    }
    if (!connected || !isTunnelProcAlive()) return failure('隧道未确认，请复查');
    guard = await guardDestructive(cfg);
    if (!guard.ok) return guard;
  }

  const command = `${MOUNT_SCRIPT} mount ${shellQuote(WEBDAV_USER)} ${shellQuote(WEBDAV_PASS)}`;
  const r = await sshRun(cfg, seatLockedCommand(guard.snapshot, command), 22000);
  const verified = await probeMount(cfg);
  if (!r.ok || r.stdout.trim() !== 'MOUNTED' || verified !== true || !isTunnelProcAlive()) {
    lastError = '远端挂载未确认，请复查';
    recordProbe(null);
    return failure(lastError);
  }
  keepMounted = true;
  lastError = '';
  lastMountedAt = new Date().toISOString();
  return { ok: true, mounted: true, mounts, pid: process.pid };
}

function ensureMount(opts = {}) {
  return runOperation('ensure', () => ensureMountImpl(opts));
}

async function unmountImpl(checkOnly = false) {
  const cfg = loadAppConfig();
  const guard = await guardDestructive(cfg);
  if (!guard.ok) return guard;
  if (checkOnly) return { ok: true, checked: true };
  if (cfg.connectionMode === 'vps') {
    const r = await sshRun(cfg, seatLockedCommand(guard.snapshot, MOUNT_SCRIPT + ' unmount'), 8000);
    // status alone also prints UNMOUNTED for a hung FUSE filesystem.
    const verify = await sshRun(cfg, `${MOUNT_SCRIPT} status && awk '$5 == "/home/dev/win-mount" { found=1 } END { exit (found || !NR) }' /proc/self/mountinfo`, 6000);
    if (!r.ok || r.stdout.trim() !== 'UNMOUNTED' || !verify.ok || verify.stdout.trim() !== 'UNMOUNTED') {
      recordProbe(null);
      return failure('无法确认远端已卸载，保留后台服务，请复查');
    }
  }
  keepMounted = false;
  if (!await stopTunnel()) {
    recordProbe(null);
    return failure('隧道退出未确认，保留后台服务，请复查');
  }
  recordProbe(false);
  lastError = '';
  return { ok: true, unmounted: true, mounted: false, pid: process.pid };
}

function shutdown() {
  return runOperation('shutdown', async () => {
    const r = await unmountImpl();
    if (!r.ok) return r;
    if (jobsBusy()) return failure('有执行任务，拒绝停止', 409);
    shuttingDown = true;
    const stopped = await cleanupLocalExecOnce();
    if (stopped?.ok !== true) {
      shuttingDown = false;
      return failure('算力桥退出未确认，保留控制服务，请复查');
    }
    publishCollabDisconnected();
    setTimeout(() => cleanupAndExit(0), 100);
    return { ok: true, stopping: true, stopped: false };
  });
}

const webdavSrv = startWinWebDavServer({
  port: WEBDAV_PORT,
  user: WEBDAV_USER,
  pass: WEBDAV_PASS,
  getMounts: availableMounts,
  draining: () => !connection.matches() || shuttingDown || (destructive && operation !== 'ensure'),
  onTransfer: delta => { davTransfers += delta; },
});
webdavSrv.on('error', (err) => {
  lastError = `WebDAV listen error: ${err.message}`;
  process.exit(1);
});

function readBody(req) {
  return new Promise((resolve) => {
    let raw = '';
    req.on('data', (c) => { raw += c; if (raw.length > 65536) req.destroy(); });
    req.on('end', () => {
      try { resolve(JSON.parse(raw)); } catch { resolve(null); }
    });
  });
}

function sendJson(res, obj, code = 200) {
  if (res.instanceBound) {
    const connectionMatches = connection.matches();
    if (!connectionMatches) { code = 409; obj = failure('连接配置已变化，请核对原实例',409); }
    obj = {...obj,instanceId:INSTANCE_ID,execPolicy:1,connectionMatches};
  }
  const buf = Buffer.from(JSON.stringify(obj), 'utf8');
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': String(buf.length) });
  res.end(buf);
}

const ctlSrv = http.createServer(async (req, res) => {
  try {
    if (req.headers['x-cage-token'] !== CTL_TOKEN) {
      return sendJson(res, { ok: false, error: 'Unauthorized' }, 401);
    }
    const urlObj = new URL(req.url, `http://127.0.0.1:${CTL_PORT}`);
    if (urlObj.pathname === '/health' && req.method === 'GET') {
      let mounts;
      try { mounts = loadLiveMounts(); } catch {
        recordProbe(null);
        publishCollabState(false);
        return sendJson(res,failure('挂载映射无效，请核对配置'),503);
      }
      if (!connection.matches()) publishCollabState(false);
      if (connection.matches() && urlObj.searchParams.get('live') === '1' && !operation && !shuttingDown) {
        const cfg = loadAppConfig();
        if (cfg?.connectionMode === 'vps') {
          const tasks = [probeMount(cfg)];
          if (localExecStarted && process.env.CAGE_EXEC_DISABLE_TUNNEL !== '1') tasks.push(refreshLocalExecReady({ live: true }));
          await Promise.all(tasks);
          publishCollabState();
        } else if (cfg?.connectionMode !== 'vmware' || keepMounted || mounts.length) recordProbe(null);
      }
      return sendJson(res, {
        ok: true, running: true, pid: process.pid, startedAt: STARTED_AT,
        webdavPort: WEBDAV_PORT, ctlPort: CTL_PORT, ...mountHealth(),
        keepMounted, davTransfers, lastMountedAt, lastError, mounts:connection.matches() ? mounts : [], localExecReady:connection.matches() && localExecReady, localExecPort: localExecBridge.port,
      });
    }
    res.instanceBound = true;
    if (!connection.matches()) return sendJson(res, failure('连接配置已变化',409),409);
    if (req.method === 'POST' && ['/ensure', '/unmount', '/shutdown'].includes(urlObj.pathname)) {
      const body = await readBody(req);
      if (body?.instanceId !== INSTANCE_ID || !connection.matches()) {
        return sendJson(res, failure('后台实例已变化，请复查', 409), 409);
      }
      if ((urlObj.pathname === '/unmount' && typeof body.checkOnly !== 'boolean') ||
          (urlObj.pathname === '/ensure' && typeof body.reuse !== 'boolean')) return sendJson(res, failure('操作参数无效',400),400);
      let r;
      if (urlObj.pathname === '/ensure') {
        r = await ensureMount({ reuse: body.reuse === true });
        if (r.ok && shouldAutoStartLocalExecOnBoot() && !localExecStarted) await ensureLocalExecStarted();
      } else if (urlObj.pathname === '/unmount') {
        r = await runOperation('unmount', () => unmountImpl(body.checkOnly === true));
      } else {
        r = await shutdown();
      }
      return sendJson(res, { ...mountHealth(), ...r }, r.ok ? 200 : r.status || 500);
    }
    if (req.headers['x-cage-instance'] !== INSTANCE_ID) return sendJson(res, failure('后台实例已变化',409),409);
    // Polls may await boot, but cannot start an executor or retry a failed bind.
    const route = urlObj.pathname;
    const mutation = req.method === 'POST';
    const body = mutation ? await readBody(req) : null;
    if (mutation && (!body || typeof body !== 'object' || Array.isArray(body))) return sendJson(res,failure('请求格式无效',400),400);
    if (route.startsWith('/local-exec/') && !localExecCleaned) {
      if (localExecStartPromise) await localExecStartPromise;
      if (!localExecStarted && urlObj.pathname !== '/local-exec/env') {
        return sendJson(res, { ok: false, unknown: true, error: '后台算力监听未启动，不能确认已有任务。请检查挂载和端口占用。' }, 503);
      }
    }
    if (!connection.matches() || shuttingDown || ((destructive || localExecCleaned) && ['/local-exec/test','/local-exec/config','/local-exec/reconnect'].includes(route))) {
      return sendJson(res,failure('后台正在切换，请稍后复查',409),409);
    }
    if (urlObj.pathname === '/local-exec/status' && req.method === 'GET') {
      const live = urlObj.searchParams.get('live') === '1';
      const epoch = ++computeEpoch;
      const st = await localExecBridge.getStatus({ live });
      observeCompute(st,epoch,!live);
      return sendJson(res, st);
    }
    if (urlObj.pathname === '/local-exec/config' && req.method === 'POST') {
      const epoch = ++computeEpoch;
      const st = await localExecBridge.setConfig({
        enabled: body.enabled,
        allowReadOnlyExec: body.allowReadOnlyExec,
      });
      observeCompute(st,epoch);
      return sendJson(res, st, st.ok ? 200 : 409);
    }
    if (urlObj.pathname === '/local-exec/reconnect' && req.method === 'POST') {
      const epoch = ++computeEpoch;
      const r = await localExecBridge.reconnect();
      observeCompute(r,epoch);
      return sendJson(res, r, r.ok ? 200 : 500);
    }
    if (urlObj.pathname === '/local-exec/env' && req.method === 'GET') {
      const refresh = urlObj.searchParams.get('refresh') === '1';
      const env = await localExecBridge.getEnv(refresh);
      return sendJson(res, env);
    }
    if (urlObj.pathname === '/local-exec/jobs' && req.method === 'GET') {
      return sendJson(res, { ok: true, jobs: localExecBridge.listJobs() });
    }
    if (urlObj.pathname === '/local-exec/logs' && req.method === 'GET') {
      const id = String(urlObj.searchParams.get('id') || '').trim();
      const tail = parseInt(urlObj.searchParams.get('tail') || '24000', 10) || 24000;
      const r = localExecBridge.getJobLogs(id, tail);
      return sendJson(res, r, r.ok ? 200 : 404);
    }
    if (urlObj.pathname === '/local-exec/kill' && req.method === 'POST') {
      const r = await localExecBridge.killJob(String(body.id || '').trim());
      return sendJson(res, r, r.ok ? 200 : r.job ? 409 : 404);
    }
    if (urlObj.pathname === '/local-exec/kill-all' && req.method === 'POST') {
      const r = await localExecBridge.killAll();
      return sendJson(res, r, r.ok ? 200 : 409);
    }
    if (urlObj.pathname === '/local-exec/test' && req.method === 'POST') {
      const r = await localExecBridge.runSelfTest();
      return sendJson(res, r, r.ok ? 200 : 500);
    }
    sendJson(res, { ok: false, error: 'Not Found' }, 404);
  } catch (err) {
    sendJson(res, { ok: false, error: String(err?.message || err) }, 500);
  }
});

function writeStateFile() {
  try {
    atomicSettings(STATE_FILE,readSettings(STATE_FILE),{
      pid: process.pid,
      startedAt: STARTED_AT,
      ...mountHealth(),
      webdavPort: WEBDAV_PORT,
      ctlPort: CTL_PORT,
      localExecPort: localExecBridge.port,
    });
  } catch {}
}

async function cleanupAndExit(code = 0) {
  if (exiting) return;
  exiting = true;
  shuttingDown = true;
  const stopped = await cleanupLocalExecOnce();
  if (!stopped.ok) {
    exiting = false;
    shuttingDown = false;
    publishCollabState(false);
    return;
  }
  publishCollabDisconnected();
  try {
    if (fs.existsSync(STATE_FILE)) {
      const cur = readJson(STATE_FILE, null);
      if (cur?.instanceId === INSTANCE_ID) fs.unlinkSync(STATE_FILE);
    }
  } catch {}
  try { if (tunnelProc) tunnelProc.kill(); } catch {}
  try { webdavSrv.closeAllConnections?.(); webdavSrv.close(); } catch {}
  try { ctlSrv.closeAllConnections?.(); ctlSrv.close(); } catch {}
  process.exit(code);
}

ctlSrv.on('error', () => process.exit(1));
ctlSrv.listen(CTL_PORT, '127.0.0.1', () => {
  writeStateFile();
  publishCollabState();
  if (shouldAutoStartLocalExecOnBoot()) {
    ensureLocalExecStarted().then(() => {
      if (shuttingDown) return;
      publishCollabState();
      if (loadAppConfig().connectionMode === 'vps' && process.env.CAGE_EXEC_DISABLE_TUNNEL !== '1') {
        for (const delayMs of [2500, 6500]) {
          setTimeout(() => {
            if (!shuttingDown) refreshLocalExecReady({ live: false }).catch(() => {});
          }, delayMs).unref();
        }
      }
    }).catch(() => {});
  }
});

// Auto-reconnect watchdog: detects dead tunnel, stale/hung remote FUSE mount, and refreshes collab-state.json
let watchdogTick = 0;
setInterval(async () => {
  if (shuttingDown) return;
  if (!connection.matches()) { writeStateFile(); publishCollabState(false); return; }
  watchdogTick++;
  if (localExecStarted) {
    await refreshLocalExecReady({ live: false });
  }
  if (keepMounted && !operation && !shuttingDown) {
    let mounts;
    try { mounts = loadLiveMounts(); } catch { recordProbe(null); publishCollabState(false); return; }
    if (mounts.length === 0) {
      keepMounted = false;
    } else if (!isTunnelProcAlive()) {
      ensureMount({ reuse: false }).then(() => publishCollabState()).catch(() => {});
    } else if (watchdogTick % 2 === 0) {
      // Every 2nd tick (60s), verify remote FUSE mount actually responds cleanly
      try {
        const cfg = loadAppConfig();
        if (cfg.connectionMode === 'vps') {
          const st = await probeMount(cfg);
          if (st === false && keepMounted && !operation) {
            ensureMount({ reuse: false }).then(() => publishCollabState()).catch(() => {});
          }
        }
      } catch {}
    }
  }
  writeStateFile();
  publishCollabState();
}, 30000).unref();

function handleExitSignal() {
  if (shuttingDown) return;
  shutdown().catch(() => {});
}

process.on('SIGINT', handleExitSignal);
process.on('SIGTERM', handleExitSignal);
