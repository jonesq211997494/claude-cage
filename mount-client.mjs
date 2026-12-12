// Client helper used by server.mjs, cage-acp.mjs, and cage-collab-ctl.mjs
// to inspect, wake on demand, remount, or stop the standalone mount-daemon.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { policyCompatible } from './connection-policy.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DAEMON_SCRIPT = path.join(__dirname, 'mount-daemon.mjs');

function getDataDir() {
  return process.env.CAGE_APP_DATA_DIR || path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), '.claude-cage'), 'ClaudeCage');
}

function getCtlPort() {
  return Number(process.env.CAGE_MOUNT_CTL_PORT || 18926);
}

function readToken() {
  try {
    const token = fs.readFileSync(path.join(getDataDir(), 'mount-daemon.token'), 'utf8').trim();
    return /^[a-f0-9]{32,128}$/i.test(token) ? token : '';
  } catch {
    return '';
  }
}

async function ctlFetch(pathname, { method = 'GET', body, timeoutMs = 4000, probe = false, instanceId } = {}) {
  const token = readToken();
  // A tokenless probe can establish connection refusal, never authenticate a daemon.
  if (!token && !probe) throw new Error('missing mount-daemon token');
  const res = await fetch(`http://127.0.0.1:${getCtlPort()}${pathname}`, {
    method, redirect: 'error', cache: 'no-store',
    headers: {
      ...(token ? { 'X-Cage-Token': token } : {}),
      ...(instanceId ? {'X-Cage-Instance':instanceId} : {}),
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!token) throw new Error('missing mount-daemon token');
  const data = await res.json();
  return { status: res.status, ok: res.ok && data.ok !== false, data };
}

const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
function unknown(error = '后台服务状态未知，请稍后复查') {
  return { ok: false, status: 503, state: 'unknown', unknown: true, running: false,
    mounted: false, tunnelUp: false, remoteMounted: null, pid: null, error };
}

function processGone(pid) {
  if (!Number.isSafeInteger(pid) || pid < 1) return false;
  try { process.kill(pid, 0); } catch (err) { return err.code === 'ESRCH'; }
  return false;
}

function noActiveState() {
  try {
    const state = JSON.parse(fs.readFileSync(path.join(getDataDir(), 'mount-daemon.json'), 'utf8'));
    return processGone(state.pid);
  } catch (err) { return err.code === 'ENOENT'; }
}

export async function getMountDaemonStatus({ live = false } = {}) {
  const missingToken = !readToken();
  try {
    const { ok, data: d } = await ctlFetch(`/health${live ? '?live=1' : ''}`, { timeoutMs: live ? 12000 : 1500, probe: true });
    if (!ok || d.ok !== true || d.running !== true || !Number.isSafeInteger(d.pid) || d.pid < 1 ||
        typeof d.tunnelUp !== 'boolean' || typeof d.mounted !== 'boolean') return unknown();
    const legacy = d.instanceId === undefined && d.expiresAt === undefined;
    if (!legacy && (typeof d.instanceId !== 'string' || !d.instanceId.trim() || !Number.isFinite(d.expiresAt) || d.expiresAt <= Date.now())) {
      return { ...unknown('后台实例无效或状态已过期，请复查'), running: true, pid: d.pid };
    }
    if (!legacy && (!policyCompatible(d) || typeof d.busy !== 'boolean' || typeof d.unknown !== 'boolean')) {
      return {...unknown('后台协议或连接身份不匹配，请核对原实例'),running:true,pid:d.pid};
    }
    // Legacy non-live health infers mounted from tunnel intent, not remote FUSE.
    const fresh = !legacy || live;
    const mounted = fresh && !d.busy && !d.unknown && d.mounted && d.tunnelUp &&
      (legacy || (d.remoteMounted === true && d.state === 'mounted' && freshProbe(d)));
    const state = d.unknown || d.busy ? 'unknown' : mounted ? 'mounted' : legacy ? (d.tunnelUp ? 'tunnel' : d.keepMounted ? 'unknown' : 'standby')
      : fresh && ['standby', 'tunnel'].includes(d.state) ? d.state : 'unknown';
    return { ...d, legacy, mounted, state, unknown: state === 'unknown',
      remoteMounted: mounted ? true : (!legacy && fresh && d.remoteMounted === false ? false : null),
      expiresAt: legacy ? Date.now() + 15000 : d.expiresAt };
  } catch (err) {
    const absent = (err?.cause?.code || err?.code) === 'ECONNREFUSED' && noActiveState();
    if (missingToken) return { ...unknown('缺少后台凭据，请复查'), canStart: absent, absent };
    if (absent) return { running: false, mounted: false, tunnelUp: false, pid: null, state: 'stopped', canStart: true };
    return unknown();
  }
}

let booting;
async function boot() {
  let st = await getMountDaemonStatus();
  if (st.running || !st.canStart) return st;
  const lock = path.join(getDataDir(), 'mount-daemon.starting');
  let owner = false;
  try {
    fs.mkdirSync(getDataDir(), { recursive: true });
    try {
      fs.writeFileSync(lock, String(process.pid), { flag: 'wx', mode: 0o600 });
      owner = true;
    } catch (err) { if (err.code !== 'EEXIST') throw err; }
    let failed = false;
    if (owner) {
      st = await getMountDaemonStatus();
      if (st.running || !st.canStart) return st;
      const child = spawn(process.execPath, [DAEMON_SCRIPT], {
        detached: true, windowsHide: true, stdio: 'ignore', env: { ...process.env },
      });
      child.once('error', () => { failed = true; });
      child.unref();
    }
    for (let i = 0; i < 30 && !failed; i++) {
      await wait(150);
      st = await getMountDaemonStatus();
      if (st.running || (!st.canStart && !noActiveState() && i > 4)) return st;
    }
  } catch {} finally {
    if (owner) { try { if (fs.readFileSync(lock,'utf8') === String(process.pid)) fs.unlinkSync(lock); } catch {} }
  }
  return unknown('无法确认后台启动，请复查实例和启动锁');
}

async function control(st, endpoint, body, timeoutMs) {
  if (!st.running || st.ok === false) return st.unknown ? st : { ...st, ok: false, status: 409, error: '后台未运行，无法确认远端挂载，请复查' };
  if (!policyCompatible(st) || st.busy) return { ok: false, running: true, status: 409,
    error: st.legacy ? '旧版后台不支持安全操作，请在空闲时升级并重启后台' : '后台正在操作，请稍后复查' };
  try {
    const r = await ctlFetch(endpoint, { method: 'POST', body: { ...body, instanceId: st.instanceId }, timeoutMs });
    if (r.data.instanceId !== st.instanceId || r.data.execPolicy !== 1 || r.data.connectionMatches !== true) throw Error('unknown instance');
    if (r.data.ok === false) return { ...r.data, ok: false, status: r.status >= 400 ? r.status : 409 };
    if (r.ok && r.data.ok === true && r.data.instanceId === st.instanceId) return { ...r.data, status: r.status };
  } catch {}
  // A timed out mutation may still be running. Recheck, never replay it.
  const check = await getMountDaemonStatus();
  return { ...unknown('后台操作结果未知，请稍后复查'), running: check.running, recheck: check.state };
}

function freshProbe(st) {
  return Number.isSafeInteger(st.checkedAt) && st.checkedAt > 0 && st.checkedAt <= Date.now() &&
    Number.isSafeInteger(st.expiresAt) && st.expiresAt > Date.now() && st.expiresAt - st.checkedAt <= 75000;
}

function confirmedMount(r) {
  return r.busy === false && r.unknown === false && freshProbe(r) &&
    r.state === 'mounted' && r.mounted === true && r.tunnelUp === true && r.remoteMounted === true;
}

function confirmedStandby(r, allowUnprobed = false) {
  if (r.busy !== false || r.unknown !== false || r.state !== 'standby' || r.mounted !== false || r.tunnelUp !== false) return false;
  // An idle daemon can report an empty map before the first probe. This is
  // not evidence of remote unmount and cannot authorize a mapping removal.
  if (allowUnprobed && r.checkedAt === null && r.remoteMounted === null) {
    const now = Date.now();
    return Number.isSafeInteger(r.expiresAt) && now < r.expiresAt && r.expiresAt <= now + 15000;
  }
  return r.remoteMounted === false && freshProbe(r);
}

function instanceChanged(st, expected) {
  if (expected !== undefined && (!st.running || st.instanceId !== expected)) {
    return { ...unknown('后台实例已变化，请复查'), running: st.running, status: 409 };
  }
}

export async function ensureMountDaemon({ ensureMounted = true, reuse = true, instanceId } = {}) {
  // A stale refresh is not permission to start a replacement process.
  if (instanceId === undefined) booting ??= boot().finally(() => { booting = null; });
  const st = await (instanceId === undefined ? booting : getMountDaemonStatus());
  const changed = instanceChanged(st, instanceId);
  if (changed) return changed;
  if (!st.running || st.ok === false) return st;
  if (!ensureMounted) return policyCompatible(st) ? st : unknown('后台协议或连接未确认');
  const r = await control(st, '/ensure', { reuse }, 65000);
  if (r.ok && !(Array.isArray(r.mounts) && (r.mounts.length ? confirmedMount(r) : confirmedStandby(r, true)))) {
    return { ...unknown('远端挂载未确认，请复查'), running: true };
  }
  return { running: true, ...r };
}

export async function unmountViaDaemon({ checkOnly = false, instanceId } = {}) {
  const st = await getMountDaemonStatus();
  const changed = instanceChanged(st, instanceId);
  if (changed) return changed;
  const r = await control(st, '/unmount', { checkOnly }, 26000);
  if (!r.ok) return r;
  if (checkOnly ? r.checked === true && (confirmedMount(r) || confirmedStandby(r))
                : r.unmounted === true && confirmedStandby(r)) return r;
  return { ...unknown('远端卸载未确认，请复查'), running: true };
}

export async function stopMountDaemon({ force = false, instanceId } = {}) {
  const st = await getMountDaemonStatus();
  const changed = instanceChanged(st, instanceId);
  if (changed) return changed;
  const r = await control(st, '/shutdown', { force }, 26000);
  if (!r.ok) return r;
  if (r.stopping !== true) return unknown('停止请求未确认，请复查');
  for (let i = 0; i < 16; i++) {
    await wait(150);
    const check = await getMountDaemonStatus();
    if (check.state === 'stopped' && processGone(st.pid)) return { ok: true, stopped: true, running: false, status: 200, instanceId: st.instanceId };
    if (check.running && check.instanceId !== st.instanceId) break;
    if (check.unknown && !check.running && i >= 2) break;
  }
  return { ...unknown('后台退出未确认，请复查实例'), stopped: false };
}

export async function daemonLocalExecRequest(subpath, { method = 'GET', body, timeoutMs = 15000, instanceId } = {}) {
  const uncertain = () => ({ok:false,status:503,data:{ok:false,unknown:true,error:'算力后台实例或协议未确认，未自动重试'}});
  const st = await getMountDaemonStatus();
  if (!st.running && (st.state === 'stopped' || st.absent)) return {ok:false,daemonDown:true,status:0,data:null};
  if (!policyCompatible(st) || instanceChanged(st,instanceId)) return uncertain();
  const norm = subpath.startsWith('/') ? subpath : '/' + subpath;
  const route = norm.split('?')[0];
  const allowed = method === 'POST' ? ['/config','/reconnect','/kill','/kill-all','/test'] : ['/status','/env','/jobs','/logs'];
  if (!allowed.includes(route) || !['GET','POST'].includes(method)) return uncertain();
  try {
    const r = await ctlFetch('/local-exec' + norm, {method,body,timeoutMs,instanceId:st.instanceId});
    if (r.data?.instanceId !== st.instanceId || r.data.execPolicy !== 1 || r.data.connectionMatches !== true) return uncertain();
    return r;
  } catch { return uncertain(); }
}

export async function ensureDaemonLocalExec({ ensureMounted = false } = {}) {
  const boot = await ensureMountDaemon({ ensureMounted, reuse: true });
  if (!policyCompatible(boot)) {
    return {ok:false,status:503,data:{ok:false,unknown:true,error:'算力后台未确认'}};
  }
  return daemonLocalExecRequest('/status', { timeoutMs: 8000, instanceId:boot.instanceId });
}
