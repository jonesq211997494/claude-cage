import { jobRecorder } from './experiments.mjs';
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import { createLocalExecServer, isInsideRoot, projectExecError } from "./win-local-exec.mjs";

// Shared by the UI process and the headless bridge. Absence means standalone
// Cage, NOT a collaboration grant. A revoked entry must survive allowlist removal.
function readProjectList(dir, name) {
  if (!dir) return [];
  try {
    const entries = JSON.parse(fs.readFileSync(path.join(dir, name), "utf8").replace(/^﻿/, ""));
    if (!Array.isArray(entries)) throw new Error();
    return entries;
  } catch (err) {
    if (err?.code === "ENOENT") return [];
    throw new Error("无法读取项目算力策略，已禁止新任务");
  }
}

function checkedPath(p) {
  if (typeof p !== "string" || !path.isAbsolute(p) || p.includes("\0")) throw new Error("项目算力策略路径无效");
  return path.resolve(p);
}

export function setProjectExecDenied(dir, project, denied) {
  const target = checkedPath(project);
  const file = path.join(dir, "local-exec-denied.json");
  const entries = readProjectList(dir, "local-exec-denied.json").map(checkedPath);
  const next = entries.filter((p) => path.relative(p, target) !== "");
  if (denied) next.push(target);
  const temp = `${file}.${crypto.randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temp, JSON.stringify(next) + "\n", { flag: "wx", mode: 0o600 });
    fs.renameSync(temp, file);
  } finally {
    try { fs.unlinkSync(temp); } catch {}
  }
}

export function getProjectExecPolicy(dir) {
  try {
    const blocked = readProjectList(dir, "local-exec-denied.json").map(checkedPath);
    for (const item of readProjectList(dir, "collab-projects.json")) {
      const root = checkedPath(typeof item === "string" ? item : item?.path);
      if (item.mode !== "rw" || item.localExec !== true) blocked.push(root);
    }
    return { blocked };
  } catch {
    return { error: "项目算力策略不可用，已禁止新任务" };
  }
}

// Only an explicit RW grant may clear an exact denial, never an ancestor's.
// Reusing an effective grant doesn't need a temporary auto-mount denial.
export function planProjectExec(policy, project, existing, { mode, localExec, autoMount }) {
  const grant = mode === "rw" && localExec === true && !policy.error &&
    !policy.blocked.some((root) => path.relative(root, project) !== "" && isInsideRoot(root, project));
  const inherit = mode === "rw" && localExec === undefined && existing?.mode === "rw" &&
    existing.localExec === true && !projectExecError(policy, project);
  return { localExec: grant || inherit, grant, blockBeforeSync: !inherit && (!grant || autoMount === true) };
}

// An unrelated update must not resurrect an earlier failed revocation on the VPS.
export function effectiveProjects(list, policy, explicitGrant = null) {
  if (!Array.isArray(policy?.blocked) || policy.error) throw Error('无法核实项目算力策略');
  return list.map(item => {
    const grant = explicitGrant && path.relative(explicitGrant, item.path) === '';
    const denied = policy.blocked.some(root => isInsideRoot(root, item.path) && !(grant && path.relative(root,item.path) === ''));
    return {...item, localExec: item.mode === 'rw' && item.localExec === true && !denied};
  });
}

export function affectedComputeJobs(project, jobs) {
  return jobs.filter((j) => j.status === "running" && isInsideRoot(project, j.localCwd))
    .map(({ id, mountName, startedAt, stopState }) => ({ id, mountName, startedAt, stopState }));
}

// Pin the owner before any I/O. Only the mount lifecycle may launch a daemon;
// a lost reply (including the initial status) is never evidence of absence.
export function createLocalExecBackend({ requiresDaemon, inProcess, requestDaemon }) {
  let local = false;
  let init;
  const unknown = (error = "无法确认后台算力桥状态。任务可能仍在运行；请检查挂载守护进程并刷新，未自动重试。") =>
    ({ ok: false, status: 503, data: { ok: false, unknown: true, error } });

  function start() {
    if (!init) {
      local = !requiresDaemon();
      init = local ? inProcess.start().catch(() => null) : Promise.resolve();
    }
    return init;
  }

  const terminal = new Set(["completed", "failed", "killed", "timeout"]);
  const validJob = (j) => typeof j?.id === "string" && /^[a-zA-Z0-9_-]+$/.test(j.id) &&
    typeof j.localCwd === "string" && path.isAbsolute(j.localCwd) &&
    (j.status === "running" ? j.finishedAt === null && j.busy === true && [null, "pending", "unconfirmed"].includes(j.stopState) : terminal.has(j.status) &&
      Number.isSafeInteger(j.finishedAt) && j.finishedAt > 0 && j.finishedAt <= Date.now() && j.busy === false &&
      (["timeout", "killed"].includes(j.status) ? j.stopState === "confirmed" : j.stopState === null));

  async function request(subpath, opts = {}) {
    const started = await init;
    if (!init || local === requiresDaemon()) return unknown("算力后端模式已变化。请确认原有任务并重启 Cage，未自动切换执行器。");
    if (local) return started === null || started?.ok === false ? unknown("本机算力监听未启动，无法确认已有任务。请检查是否已有实例。") : null;
    // One transport invocation, including for config, self-test and termination.
    let r;
    try { r = await requestDaemon(subpath, opts); } catch { return unknown(); }
    const data = r?.data;
    const route = subpath.split("?")[0];
    if (!r || r.daemonDown || !Number.isInteger(r.status) || r.status < 200 || r.status > 599 ||
        typeof data?.ok !== "boolean" || r.ok !== data.ok || (data.ok && r.status >= 300) ||
        (r.status === 404 && (data.error === "Not Found" || !["/logs", "/kill"].includes(route)))) return unknown();
    if (!data.ok) return r;
    if (data.execPolicy !== 1 || data.connectionMatches !== true || typeof data.instanceId !== 'string' ||
        !data.instanceId.trim() || (opts.instanceId !== undefined && data.instanceId !== opts.instanceId)) return unknown('旧后台无法核实算力撤权或退出结果，请在空闲时升级并重启后台。');
    if (data.unknown || data.resultUnknown) return unknown();
    if (["/status", "/config", "/reconnect", "/jobs"].includes(route)) {
      if (!Array.isArray(data.jobs) || !data.jobs.every(validJob)) return unknown();
      if (route !== "/jobs" && (typeof data.enabled !== "boolean" ||
          data.runningCount !== data.jobs.filter((j) => j.status === "running").length)) return unknown();
      if (route === "/config" && (data.stopResult?.ok === false || (!data.enabled && data.runningCount) ||
          ["enabled", "allowReadOnlyExec"].some((key) => opts.body?.[key] !== undefined && opts.body[key] !== data[key]))) return unknown();
    }
    if (route === "/kill" && (!validJob(data.job) || data.job.status === "running" || data.job.id !== opts.body?.id)) return unknown();
    if (route === "/kill-all" && (data.runningCount !== 0 || !Array.isArray(data.remaining) || data.remaining.length || !Number.isInteger(data.killed) || data.killed < 0)) return unknown();
    if (route === "/logs" && (!validJob(data.job) || data.job.id !== new URL(subpath, "http://localhost").searchParams.get("id") ||
        typeof data.job.stdout !== "string" || typeof data.job.stderr !== "string")) return unknown();
    if (route === "/env" && (!Array.isArray(data.gpus) || !Number.isFinite(data.detectedAt))) return unknown();
    if (route === "/test" && (typeof data.summary !== "string" || !data.summary.trim())) return unknown();
    return r;
  }

  return { start, request, isLocal: () => local };
}

const REMOTE_ENV_PATH = "/run/claude-cage/local-exec.env";
const DEFAULT_EXEC_PORT = Number(process.env.CAGE_EXEC_PORT || 18928);

function sshBin() {
  return process.platform === "win32"
    ? path.join(process.env.SystemRoot || "C:\\Windows", "System32", "OpenSSH", "ssh.exe")
    : "/usr/bin/ssh";
}

function loadExecConfig(filePath) {
  const defaults = { enabled: true, allowReadOnlyExec: false };
  if (!filePath) return defaults;
  try {
    const raw = JSON.parse(fs.readFileSync(filePath, "utf8").replace(/^\uFEFF/, ""));
    if (!raw || typeof raw !== "object" || Array.isArray(raw) || typeof raw.enabled !== "boolean" ||
        (raw.allowReadOnlyExec !== undefined && typeof raw.allowReadOnlyExec !== "boolean")) throw new Error();
    return { enabled: raw.enabled, allowReadOnlyExec: raw.allowReadOnlyExec === true };
  } catch (err) {
    if (err?.code === "ENOENT") return defaults;
    return { enabled: false, allowReadOnlyExec: false, error: "\u7B97\u529B\u914D\u7F6E\u65E0\u6CD5\u8BFB\u53D6\u6216\u683C\u5F0F\u9519\u8BEF\uFF0C\u5DF2\u7981\u6B62\u65B0\u4EFB\u52A1\uFF0C\u8BF7\u68C0\u67E5\u5E76\u91CD\u65B0\u4FDD\u5B58" };
  }
}

/**
 * Manages the Windows-local execution HTTP server (127.0.0.1:18928),
 * dedicated reverse SSH tunnel to the VPS (completely independent of mount-daemon's FUSE mount),
 * RAM-only Bearer token sync (/run/claude-cage/local-exec.env), and auto-reconnect watchdog.
 */
export function createLocalExecBridge({
  appDataDir,
  getConnMode = () => "vps",
  getSshBaseArgs = () => [],
  sshRun,
  spawnSsh,
  getMounts = () => [],
  port = DEFAULT_EXEC_PORT,
  disableTunnel = process.env.CAGE_EXEC_DISABLE_TUNNEL === "1"
} = {}) {
  const cfgPath = appDataDir ? path.join(appDataDir, "local-exec-config.json") : "";
  const execPort = Math.max(1024, Math.min(65535, Number(port) || 18928));

  let config = loadExecConfig(cfgPath);

  function saveConfig(next) {
    if (cfgPath) {
      const temp = `${cfgPath}.${crypto.randomUUID()}.tmp`;
      try {
        fs.mkdirSync(path.dirname(cfgPath), { recursive: true });
        fs.writeFileSync(temp, JSON.stringify({ ...next, updatedAt: Date.now() }, null, 2) + "\n", { flag: "wx", mode: 0o600 });
        fs.renameSync(temp, cfgPath);
      } catch {
        // Apply restrictions immediately, but never expand permissions on a failed write.
        config = {
          enabled: config.enabled && next.enabled,
          allowReadOnlyExec: config.allowReadOnlyExec && next.allowReadOnlyExec,
          error: "算力配置保存失败，限制仅在当前进程生效，重启前请检查并重新保存"
        };
        return config;
      } finally {
        try { fs.unlinkSync(temp); } catch {}
      }
    }
    config = next;
    return config;
  }

  const token = crypto.randomBytes(24).toString("hex");
  const execSrv = createLocalExecServer({
    port: execPort,
    token,
    getMounts,
    onJobEvent: jobRecorder(appDataDir),
    getProjectPolicy: () => getProjectExecPolicy(appDataDir),
    getConfig: () => config
  });

  let serverListening = false;
  let serverError = "";
  let tunnelProc = null;
  let tunnelUp = false;
  let tokenSynced = false;
  let lastConnectedAt = 0;
  let lastError = "";
  let inFlightEnsure = null;
  let watchdogTimer = null;
  let closed = false;

  function isTunnelProcAlive() {
    return Boolean(tunnelProc && tunnelProc.exitCode === null && !tunnelProc.killed);
  }

  function killTunnelProc() {
    tunnelUp = false;
    if (tunnelProc) {
      const old = tunnelProc;
      tunnelProc = null;
      try { old.kill(); } catch {}
    }
  }

  function writeRemoteEnvFile() {
    return new Promise((resolve) => {
      if (typeof spawnSsh !== "function") return resolve({ ok: false, error: "spawnSsh 不可用" });
      const cmd =
        `mkdir -p /run/claude-cage && chmod 700 /run/claude-cage && umask 077 && ` +
        `cat > ${REMOTE_ENV_PATH}.tmp && chmod 600 ${REMOTE_ENV_PATH}.tmp && mv -f ${REMOTE_ENV_PATH}.tmp ${REMOTE_ENV_PATH} && echo SYNC_OK`;
      const child = spawnSsh(cmd);
      let stdout = "";
      let stderr = "";
      let done = false;
      const finish = (ok, err = "") => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve({ ok, error: err });
      };
      const timer = setTimeout(() => {
        try { child.kill(); } catch {}
        finish(false, "同步本机执行凭证超时");
      }, 10000);
      child.stdout.on("data", (d) => { stdout += d.toString("utf8"); });
      child.stderr.on("data", (d) => { stderr += d.toString("utf8"); });
      child.on("error", (err) => finish(false, String(err?.message || err)));
      child.on("close", (code) => {
        const ok = code === 0 && stdout.includes("SYNC_OK");
        finish(ok, ok ? "" : (stderr.trim() || stdout.trim() || `SSH exit ${code}`));
      });
      child.stdin.on("error", () => {});
      child.stdin.end(`CAGE_LOCAL_EXEC_PORT=${execPort}\nCAGE_LOCAL_EXEC_TOKEN=${token}\n`);
    });
  }

  async function removeRemoteEnvFile() {
    const hadSynced = tokenSynced;
    tokenSynced = false;
    if (!hadSynced || getConnMode() !== "vps" || typeof sshRun !== "function" || disableTunnel) return;
    try {
      await sshRun(`rm -f ${REMOTE_ENV_PATH} ${REMOTE_ENV_PATH}.tmp 2>/dev/null || true`, 6000);
    } catch {}
  }

  async function checkRemotePortListening() {
    if (typeof sshRun !== "function") return false;
    const r = await sshRun(`ss -ltn | grep -q "127.0.0.1:${execPort}" && echo UP || echo DOWN`, 5000);
    return r.ok && r.stdout.trim() === "UP";
  }

  async function ensureServerListening() {
    if (serverListening) return true;
    try {
      await execSrv.listen();
      serverListening = true;
      serverError = "";
      return true;
    } catch (err) {
      serverListening = false;
      serverError = err?.code === "EADDRINUSE"
        ? `本机端口 127.0.0.1:${execPort} 已被占用（可能已有另一个 Claude Cage 实例正在运行）`
        : String(err?.message || err);
      lastError = serverError;
      return false;
    }
  }

  async function ensureConnectedImpl({ forceReconnect = false } = {}) {
    if (closed) return { ok: false, error: "服务正在关闭" };
    if (!config.enabled) {
      killTunnelProc();
      await removeRemoteEnvFile();
      return { ok: true, enabled: false, tunnelUp: false };
    }
    if (getConnMode() !== "vps") {
      killTunnelProc();
      return { ok: false, error: "本机算力执行桥仅在远程 VPS 模式下启用" };
    }
    if (!(await ensureServerListening())) {
      return { ok: false, error: serverError || "本机执行监听服务未启动" };
    }
    if (disableTunnel) {
      return { ok: true, enabled: true, tunnelUp: false, disabledTunnel: true };
    }

    if (!forceReconnect && isTunnelProcAlive() && tunnelUp && tokenSynced) {
      const up = await checkRemotePortListening();
      if (up) {
        lastError = "";
        return { ok: true, enabled: true, tunnelUp: true };
      }
    }

    killTunnelProc();
    const baseArgs = getSshBaseArgs();
    if (!Array.isArray(baseArgs) || baseArgs.length === 0) {
      lastError = "SSH 连接参数未就绪";
      return { ok: false, error: lastError };
    }

    // Spawn dedicated reverse tunnel independent of WebDAV mount-daemon (18925)
    const proc = spawn(
      sshBin(),
      [
        "-N",
        "-o", "ExitOnForwardFailure=yes",
        "-o", "ServerAliveInterval=20",
        "-o", "ServerAliveCountMax=3",
        "-R", `127.0.0.1:${execPort}:127.0.0.1:${execPort}`,
        ...baseArgs
      ],
      { windowsHide: true, stdio: ["ignore", "ignore", "pipe"] }
    );
    tunnelProc = proc;
    let tunnelStderr = "";
    proc.stderr?.on("data", (d) => {
      tunnelStderr = (tunnelStderr + d.toString("utf8")).slice(-600);
    });
    proc.on("error", (err) => {
      if (tunnelProc === proc) {
        tunnelProc = null;
        tunnelUp = false;
        lastError = `SSH 反向隧道启动失败: ${String(err?.message || err)}`;
      }
    });
    proc.on("close", () => {
      if (tunnelProc === proc) {
        tunnelProc = null;
        tunnelUp = false;
      }
    });

    let remoteReady = false;
    for (let i = 0; i < 16; i++) {
      await new Promise((r) => setTimeout(r, 300));
      if (tunnelProc !== proc || !isTunnelProcAlive()) break;
      if (await checkRemotePortListening()) {
        remoteReady = true;
        break;
      }
    }

    if (!remoteReady) {
      killTunnelProc();
      lastError = tunnelStderr.trim()
        ? `SSH 反向隧道建立失败：${tunnelStderr.trim()}`
        : `VPS 远端未能监听 127.0.0.1:${execPort}（请检查 SSH 连接或端口占用）`;
      return { ok: false, error: lastError };
    }

    const syncRes = await writeRemoteEnvFile();
    if (!syncRes.ok) {
      killTunnelProc();
      lastError = `同步远端临时凭证失败：${syncRes.error}`;
      return { ok: false, error: lastError };
    }

    tunnelUp = true;
    tokenSynced = true;
    lastConnectedAt = Date.now();
    lastError = "";
    return { ok: true, enabled: true, tunnelUp: true };
  }

  function ensureConnected(opts = {}) {
    if (!inFlightEnsure) {
      inFlightEnsure = ensureConnectedImpl(opts).finally(() => {
        inFlightEnsure = null;
      });
    }
    return inFlightEnsure;
  }

  function scheduleWatchdog() {
    if (watchdogTimer || closed) return;
    watchdogTimer = setTimeout(async () => {
      watchdogTimer = null;
      if (closed) return;
      try {
        if (config.enabled && getConnMode() === "vps" && !disableTunnel) {
          if (!serverListening || !isTunnelProcAlive() || !tunnelUp || !tokenSynced) {
            await ensureConnected({ forceReconnect: false });
          }
        }
      } catch {}
      scheduleWatchdog();
    }, 25000);
    if (typeof watchdogTimer.unref === "function") watchdogTimer.unref();
  }

  async function start() {
    if (closed || !(await ensureServerListening()) || closed) return { ok: false, port: execPort, error: serverError || "执行桥正在关闭" };
    if (config.enabled && getConnMode() === "vps" && !disableTunnel) {
      ensureConnected({ forceReconnect: false }).catch(() => {});
    }
    scheduleWatchdog();
    return { ok: serverListening, port: execPort, error: serverError };
  }

  async function setConfig(partial = {}) {
    if (closed) return { ok: false, closing: true, error: "执行桥正在关闭，请确认任务退出后重启后台" };
    if ([partial.enabled, partial.allowReadOnlyExec].some((v) => v !== undefined && typeof v !== "boolean")) {
      return { ok: false, error: "算力开关必须为布尔值" };
    }
    const prevEnabled = config.enabled;
    const next = saveConfig({
      enabled: partial.enabled !== undefined ? Boolean(partial.enabled) : config.enabled,
      allowReadOnlyExec: partial.allowReadOnlyExec !== undefined ? Boolean(partial.allowReadOnlyExec) : config.allowReadOnlyExec
    });
    let stopResult;
    if (!next.enabled) {
      const stopping = execSrv.killAllRunning();
      killTunnelProc();
      await removeRemoteEnvFile();
      stopResult = await stopping;
      lastError = stopResult.error || "";
    } else if (!next.error && (!prevEnabled || !isTunnelProcAlive() || !tunnelUp)) {
      await ensureConnected({ forceReconnect: true });
    }
    const st = await getStatus({ live: false });
    if (next.error || (stopResult && !stopResult.ok)) {
      return { ...st, ok: false, error: [next.error, stopResult?.error].filter(Boolean).join("；"), stopResult };
    }
    return { ...st, stopResult };
  }

  async function reconnect() {
    if (!config.enabled) {
      return { ok: false, error: "本机算力执行桥总开关已关闭，请先开启后再重连" };
    }
    const r = await ensureConnected({ forceReconnect: true });
    const st = await getStatus({ live: false });
    return { ...st, ok: r.ok, error: r.error || st.lastError || "" };
  }

  function resetTunnel() {
    killTunnelProc();
    tokenSynced = false;
    if (config.enabled && getConnMode() === "vps" && !disableTunnel && !closed) {
      setTimeout(() => {
        ensureConnected({ forceReconnect: true }).catch(() => {});
      }, 400);
    }
  }

  async function getStatus({ live = false } = {}) {
    const vpsMode = getConnMode() === "vps";
    let remotePortUp = tunnelUp && isTunnelProcAlive();
    let remoteTools = null;

    if (live && vpsMode && typeof sshRun === "function") {
      const probeCmd = [
        `PORT_UP=$(ss -ltn | grep -q "127.0.0.1:${execPort}" && echo 1 || echo 0)`,
        `ENV_OK=$([ -r ${REMOTE_ENV_PATH} ] && echo 1 || echo 0)`,
        `CLI_OK=$([ -x /usr/local/bin/win-run ] && echo 1 || echo 0)`,
        `MCP_OK=$([ -x /usr/local/bin/cage-local-exec-mcp.py ] && echo 1 || echo 0)`,
        `MCP_REG=$(python3 -c 'import json,os; d=json.load(open("/home/dev/.claude.json")) if os.path.isfile("/home/dev/.claude.json") else {}; print(1 if "win-local-exec" in (d.get("mcpServers") or {}) else 0)' 2>/dev/null || echo 0)`,
        `printf '{"portUp":%s,"envOk":%s,"cliOk":%s,"mcpOk":%s,"mcpRegistered":%s}\n' "$PORT_UP" "$ENV_OK" "$CLI_OK" "$MCP_OK" "$MCP_REG"`
      ].join("; ");
      const r = await sshRun(probeCmd, 8000);
      if (r.ok) {
        try {
          const parsed = JSON.parse(r.stdout.trim().split(/\r?\n/).pop() || "{}");
          if (!['portUp','envOk','cliOk','mcpOk','mcpRegistered'].every(k => parsed[k] === 0 || parsed[k] === 1)) throw Error('invalid status');
          remoteTools = {
            portUp: Boolean(parsed.portUp),
            envOk: Boolean(parsed.envOk),
            cliOk: Boolean(parsed.cliOk),
            mcpOk: Boolean(parsed.mcpOk),
            mcpRegistered: Boolean(parsed.mcpRegistered)
          };
          remotePortUp = remoteTools.portUp && isTunnelProcAlive();
          tunnelUp = remotePortUp;
          tokenSynced = tokenSynced && remoteTools.envOk;
        } catch {}
      }
    }

    const jobs = execSrv.listJobs();
    const runningCount = jobs.filter((j) => j.status === "running").length;
    const policy = getProjectExecPolicy(appDataDir);
    const env = execSrv.envSnapshot();

    return {
      ok: true,
      vpsMode,
      enabled: !closed && config.enabled,
      closing: closed,
      allowReadOnlyExec: config.allowReadOnlyExec,
      port: execPort,
      serverListening,
      serverError,
      tunnelProcAlive: isTunnelProcAlive(),
      tunnelUp: remotePortUp,
      tokenSynced,
      ready: Boolean(!closed && !policy.error && !config.error && config.enabled && vpsMode && serverListening && remotePortUp && tokenSynced &&
        (!live || remoteTools?.cliOk && remoteTools?.mcpOk)),
      lastConnectedAt,
      lastError,
      remoteTools,
      runningCount,
      totalJobs: jobs.length,
      jobs,
      configError: config.error || "",
      policyError: policy.error || "",
      blockedProjects: policy.blocked || [],
      authorizedDirs: execSrv.authorizedDirs(),
      env
    };
  }

  async function runSelfTest() {
    if (!config.enabled) {
      return { ok: false, error: "本机算力执行桥已关闭，请先开启总开关" };
    }
    if (getConnMode() !== "vps") {
      return { ok: false, error: "仅支持在远程 VPS 模式下执行端到端隧道测试" };
    }
    const conn = await ensureConnected({ forceReconnect: false });
    if (!conn.ok) return { ok: false, error: conn.error || "SSH 反向隧道未就绪" };

    const mounts = execSrv.authorizedDirs();
    const writable = mounts.find((m) => !m.readOnly) || (config.allowReadOnlyExec && mounts[0]);
    const started = Date.now();

    if (!writable) {
      // Still verify VPS -> 127.0.0.1:18928 /health + /env round-trip via win-run --env
      const r = await sshRun("/usr/local/bin/win-run --env", 15000);
      const rttMs = Date.now() - started;
      if (!r.ok) {
        return { ok: false, rttMs, error: (r.stderr || r.stdout || "VPS 无法回连本机执行桥").trim() };
      }
      return {
        ok: true,
        rttMs,
        mode: "env-only",
        summary: "VPS -> SSH 反向隧道 -> 本机环境探测连通（当前没有可执行的挂载根目录，未运行项目命令）",
        output: r.stdout.trim()
      };
    }

    const remoteDir = `/home/dev/win-mount/${writable.name}`;
    const qDir = `'${remoteDir.replace(/'/g, "'\\''")}'`;
    const testCmd = `/usr/local/bin/win-run -d ${qDir} -t 20 'Write-Output ("CAGE_WIN_EXEC_OK host=" + $env:COMPUTERNAME + " cwd=" + (Get-Location).Path)'`;
    const r = await sshRun(testCmd, 25000);
    const rttMs = Date.now() - started;
    const out = (r.stdout || "").trim();
    if (!r.ok || !out.includes("CAGE_WIN_EXEC_OK")) {
      return {
        ok: false,
        rttMs,
        error: (r.stderr || out || "端到端执行测试失败").trim()
      };
    }
    return {
      ok: true,
      rttMs,
      mode: "full-exec",
      remoteDir,
      localPath: writable.localPath,
      output: out,
      summary: `VPS -> SSH 反向隧道 -> Windows 本机执行闭环通过 (${rttMs} ms)`
    };
  }

  function cleanup() {
    closed = true;
    if (watchdogTimer) {
      clearTimeout(watchdogTimer);
      watchdogTimer = null;
    }
    killTunnelProc();
    return execSrv.close();
  }

  return {
    port: execPort,
    start,
    getStatus,
    setConfig,
    reconnect,
    resetTunnel,
    getEnv: (force = false) => execSrv.getEnv(force),
    listJobs: () => execSrv.listJobs(),
    getJobLogs: (id, tail = 20000) => execSrv.getJobLogs(id, tail),
    killJob: (id) => execSrv.killJob(id),
    killAll: () => execSrv.killAllRunning(),
    runSelfTest,
    cleanup
  };
}
