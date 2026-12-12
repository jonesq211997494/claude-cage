import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";
import { spawn, execFile } from "node:child_process";

const MAX_OUTPUT_BYTES = 256 * 1024; // 256 KiB per stream per job
const MAX_JOB_HISTORY = 50;
const MAX_SYNC_TIMEOUT_SEC = 600;
const DEFAULT_SYNC_TIMEOUT_SEC = 120;

const BLOCKED_COMMAND_PATTERNS = [
  { re: /\bformat(?:\.com)?\s+[a-z]:/i, reason: "禁止磁盘格式化命令 (format)" },
  { re: /\bdiskpart\b/i, reason: "禁止磁盘分区工具 (diskpart)" },
  { re: /\bbcdedit\b/i, reason: "禁止修改系统引导 (bcdedit)" },
  { re: /\b(?:shutdown|restart-computer|stop-computer)\b/i, reason: "禁止关机或重启宿主机命令" },
  { re: /\breg\s+(?:delete|add)\s+(?:hklm|hkcr|hkcu\\software\\microsoft\\windows\\currentversion\\run)/i, reason: "禁止修改系统关键注册表" },
  { re: /\bcipher\s+\/w:/i, reason: "禁止磁盘擦除命令 (cipher /w)" },
  { re: /\brm\s+-[a-z]*r[a-z]*f[a-z]*\s+(?:\/|\*|~|c:\\|c:\/)/i, reason: "禁止递归删除根目录或系统盘" },
  { re: /\bremove-item\b[^\n]*(?:\s-(?:recurse|r)\b[^\n]*(?:c:[\\/]|\\windows\b|\\program files\b)|(?:c:[\\/]|\\windows\b|\\program files\b)[^\n]*\s-(?:recurse|r)\b)/i, reason: "禁止递归删除系统目录" },
  { re: /\b(?:rd|rmdir)\s+(?:\/s\s+\/q|\/q\s+\/s)\s+(?:[a-z]:[\\/]\s*$|[a-z]:[\\/](?:windows|program files)\b)/i, reason: "禁止递归删除整盘根目录或系统目录" },
  { re: /\bnet\s+(?:user|localgroup)\b/i, reason: "禁止修改系统用户或权限组" },
  { re: /\bset-executionpolicy\b/i, reason: "禁止修改系统全局执行策略" }
];

function normPathForCompare(p) {
  const resolved = path.resolve(String(p || ""));
  const trimmed = resolved.replace(/[\\/]+$/, "");
  const canonical = /^[a-zA-Z]:$/.test(trimmed) ? `${trimmed}\\` : trimmed;
  return process.platform === "win32" ? canonical.toLowerCase() : canonical;
}

export function isInsideRoot(rootReal, targetReal) {
  const r = normPathForCompare(rootReal);
  const t = normPathForCompare(targetReal);
  if (t === r) return true;
  const prefix = r.endsWith(path.sep) ? r : `${r}${path.sep}`;
  return t.startsWith(prefix);
}

/**
 * Checks whether a command string contains destructive host-level operations.
 */
export function checkCommandSafety(command) {
  const cmd = String(command || "").trim();
  if (!cmd) return { ok: false, error: "命令不能为空" };
  if (cmd.length > 16000) return { ok: false, error: "命令长度超出 16 KB 限制" };
  if (cmd.includes("\0")) return { ok: false, error: "命令包含非法空字符" };
  for (const rule of BLOCKED_COMMAND_PATTERNS) {
    if (rule.re.test(cmd)) {
      return { ok: false, error: `已拦截高危系统命令：${rule.reason}` };
    }
  }
  return { ok: true };
}

/**
 * Resolves a requested working directory (either VPS "/home/dev/win-mount/<name>[/...]" OR
 * Windows "E:\\..." path) and verifies it lives strictly inside an active mounted directory
 * without crossing symlinks or NTFS junctions.
 */
export function projectExecError(policy, cwd) {
  if (!Array.isArray(policy?.blocked) || policy.error) return "项目算力策略不可用，已禁止新任务";
  if (policy.blocked.some((root) => isInsideRoot(root, cwd))) {
    return "该项目或上级目录已拒绝或撤销算力权限。共用执行桥无法区分来源，独立 Cage 也禁止在此新建任务。";
  }
  return "";
}

export function resolveExecCwd(inputCwd, liveMounts = [], { allowReadOnly = false, policy = { blocked: [] } } = {}) {
  const mounts = Array.isArray(liveMounts) ? liveMounts : [];
  if (mounts.length === 0) {
    return { ok: false, error: "当前没有已挂载的本机工作目录，请先在 Claude Cage 中挂载一个本机文件夹" };
  }

  const raw = String(inputCwd || "").trim().replace(/^["']|["']$/g, "");
  let candidateWin = "";
  let matchedMount = null;

  if (!raw) {
    // Default to first writable mount (or first mount)
    matchedMount = mounts.find((m) => m && !m.readOnly) || mounts[0];
    candidateWin = matchedMount?.localPath || "";
  } else if (raw.startsWith("/home/dev/win-mount/")) {
    const rest = raw.slice("/home/dev/win-mount/".length).replace(/\/+$/, "");
    const segs = rest.split("/").filter(Boolean);
    if (segs.length === 0 || segs.includes("..")) {
      return { ok: false, error: `非法挂载路径：${raw}` };
    }
    const mName = segs[0];
    matchedMount = mounts.find((m) => m && m.name === mName) || null;
    if (!matchedMount || !matchedMount.localPath) {
      return { ok: false, error: `目录未授权或未挂载：${raw}（仅允许在 Cage 已挂载的本机目录内执行）` };
    }
    candidateWin = segs.length > 1 ? path.join(matchedMount.localPath, ...segs.slice(1)) : matchedMount.localPath;
  } else if (raw === "/home/dev/win-mount") {
    return { ok: false, error: "请指定具体的已挂载项目目录（例如 /home/dev/win-mount/你的项目）" };
  } else if (raw.startsWith("/")) {
    return { ok: false, error: `云端路径 ${raw} 不是本机挂载目录；请指定 /home/dev/win-mount/<项目> 或对应的 Windows 本地路径` };
  } else {
    // Direct Windows path: find deepest matching mount root
    const targetCmp = normPathForCompare(raw);
    let bestLen = -1;
    for (const m of mounts) {
      if (!m || !m.localPath) continue;
      const rCmp = normPathForCompare(m.localPath);
      const pref = rCmp.endsWith(path.sep) ? rCmp : `${rCmp}${path.sep}`;
      if (targetCmp === rCmp || targetCmp.startsWith(pref)) {
        if (rCmp.length > bestLen) {
          bestLen = rCmp.length;
          matchedMount = m;
        }
      }
    }
    if (!matchedMount) {
      return { ok: false, error: `目录未在 Cage 本机直连白名单中：${raw}` };
    }
    candidateWin = path.resolve(raw);
  }

  if (!matchedMount?.localPath || !path.isAbsolute(matchedMount.localPath)) return { ok: false, error: "挂载目录无效" };
  const denied = projectExecError(policy, candidateWin);
  if (denied) return { ok: false, error: denied };
  if (matchedMount.readOnly && !allowReadOnly) {
    return { ok: false, error: `目录「${matchedMount.name}」当前为只读挂载，已禁止在该目录执行本地代码（可在 Cage 中改为可读写）` };
  }

  // Verify realpaths on disk and reject symlinks/junctions escaping the mount root
  let rootReal;
  try {
    rootReal = fs.realpathSync.native ? fs.realpathSync.native(path.resolve(matchedMount.localPath)) : fs.realpathSync(path.resolve(matchedMount.localPath));
    if (!fs.statSync(rootReal).isDirectory()) {
      return { ok: false, error: `挂载根目录不存在：${matchedMount.localPath}` };
    }
  } catch {
    return { ok: false, error: `无法访问本机挂载根目录：${matchedMount.localPath}` };
  }

  let targetReal;
  try {
    if (!fs.existsSync(candidateWin)) {
      return { ok: false, error: `目标工作目录不存在：${candidateWin}` };
    }
    const lst = fs.lstatSync(candidateWin);
    if (lst.isSymbolicLink()) {
      return { ok: false, error: `出于安全策略禁止在符号链接目录执行：${candidateWin}` };
    }
    targetReal = fs.realpathSync.native ? fs.realpathSync.native(candidateWin) : fs.realpathSync(candidateWin);
    if (!fs.statSync(targetReal).isDirectory()) {
      return { ok: false, error: `目标路径不是文件夹：${candidateWin}` };
    }
  } catch (err) {
    return { ok: false, error: `无法访问工作目录：${String(err?.message || err)}` };
  }

  if (!isInsideRoot(rootReal, targetReal)) {
    return { ok: false, error: `路径越界：目标目录不在已授权挂载根 ${rootReal} 内` };
  }

  const realDenied = projectExecError(policy, targetReal);
  if (realDenied) return { ok: false, error: realDenied };
  if (!allowReadOnly && mounts.some((m) => m?.readOnly && m.localPath && isInsideRoot(m.localPath, targetReal))) {
    return { ok: false, error: "目标目录属于只读挂载" };
  }

  // Compute corresponding VPS mount path for clear display
  const rel = path.relative(rootReal, targetReal);
  const relPosix = rel ? rel.split(path.sep).filter(Boolean).join("/") : "";
  const remotePath = relPosix
    ? `/home/dev/win-mount/${matchedMount.name}/${relPosix}`
    : `/home/dev/win-mount/${matchedMount.name}`;

  return {
    ok: true,
    localCwd: targetReal,
    remotePath,
    mountName: matchedMount.name,
    readOnly: Boolean(matchedMount.readOnly)
  };
}

function execQuick(file, args, timeoutMs = 4000) {
  return new Promise((resolve) => {
    execFile(file, args, { timeout: timeoutMs, windowsHide: true, maxBuffer: 1024 * 1024 }, (err, stdout, stderr) => {
      resolve({ ok: !err, stdout: String(stdout || "").trim(), stderr: String(stderr || "").trim() });
    });
  });
}

function findFirstExisting(paths) {
  for (const p of paths) {
    try {
      if (p && fs.existsSync(p)) return p;
    } catch {}
  }
  return "";
}

/**
 * Probes local Windows compute capabilities (CPU, RAM, NVIDIA GPU/VRAM, Conda, Python, Node, MATLAB).
 */
export async function detectLocalComputeEnv(liveMounts = []) {
  const home = os.homedir();
  const condaCandidates = [
    path.join(home, "miniconda3", "Scripts", "conda.exe"),
    path.join(home, "anaconda3", "Scripts", "conda.exe"),
    path.join(home, "miniforge3", "Scripts", "conda.exe"),
    "C:\\ProgramData\\miniconda3\\Scripts\\conda.exe",
    "C:\\ProgramData\\anaconda3\\Scripts\\conda.exe",
    "D:\\miniconda3\\Scripts\\conda.exe",
    "D:\\anaconda3\\Scripts\\conda.exe",
  ];
  const detectedCondaExe = findFirstExisting(condaCandidates);

  const [gpuRes, pyRes, nodeRes, condaPathRes, uvRes, matlabRes] = await Promise.all([
    execQuick("nvidia-smi", ["--query-gpu=name,memory.total,memory.free,driver_version", "--format=csv,noheader"], 4000),
    execQuick("python", ["--version"], 3000),
    execQuick(process.execPath, ["--version"], 3000),
    detectedCondaExe
      ? execQuick(detectedCondaExe, ["env", "list", "--json"], 5000)
      : execQuick("conda", ["env", "list", "--json"], 4000),
    execQuick("uv", ["--version"], 3000),
    execQuick("where.exe", ["matlab"], 2500)
  ]);

  const gpus = [];
  if (gpuRes.ok && gpuRes.stdout) {
    for (const ln of gpuRes.stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean)) {
      const parts = ln.split(",").map((s) => s.trim());
      if (parts.length >= 2) {
        gpus.push({ name: parts[0], memoryTotal: parts[1], memoryFree: parts[2] || "", driver: parts[3] || "" });
      }
    }
  }

  let condaEnvs = [];
  if (condaPathRes.ok && condaPathRes.stdout) {
    try {
      const j = JSON.parse(condaPathRes.stdout);
      if (Array.isArray(j.envs)) {
        condaEnvs = j.envs.map((ep) => ({ name: path.basename(ep), path: ep }));
      }
    } catch {}
  }

  const pyVer = (pyRes.ok ? (pyRes.stdout || pyRes.stderr) : "").replace(/\r?\n/g, " ").trim();
  const isWindowsStoreStub = !pyVer || /Microsoft Store/i.test(pyVer);

  return {
    ok: true,
    platform: process.platform,
    hostname: os.hostname(),
    cpus: os.cpus()?.length || 0,
    totalMemGB: Math.round((os.totalmem() / (1024 ** 3)) * 10) / 10,
    freeMemGB: Math.round((os.freemem() / (1024 ** 3)) * 10) / 10,
    gpus,
    detectedAt: Date.now(),
    gpuProbe: gpuRes.ok ? (gpus.length ? "detected" : "empty") : "unavailable",
    python: isWindowsStoreStub ? "" : pyVer,
    condaExe: detectedCondaExe || (condaPathRes.ok ? "conda" : ""),
    condaEnvs,
    uv: uvRes.ok ? uvRes.stdout : "",
    node: nodeRes.ok ? nodeRes.stdout : process.version,
    matlab: matlabRes.ok ? matlabRes.stdout.split(/\r?\n/)[0].trim() : "",
    authorizedDirs: (liveMounts || []).map((m) => ({
      name: m.name,
      localPath: m.localPath,
      remotePath: `/home/dev/win-mount/${m.name}`,
      readOnly: Boolean(m.readOnly)
    }))
  };
}

// A successful signal is not evidence of exit. Only ChildProcess.close retires a job.
function killProcessTree(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  if (process.platform === "win32") {
    return new Promise((resolve) => {
      execFile("taskkill.exe", ["/PID", String(pid), "/T", "/F"], { windowsHide: true, timeout: 3000 }, (err) => resolve(!err));
    });
  }
  try { return process.kill(-pid, "SIGKILL"); } catch { return false; }
}

function appendBounded(bufObj, key, chunkStr) {
  const next = (bufObj[key] || "") + chunkStr;
  if (Buffer.byteLength(next) <= MAX_OUTPUT_BYTES) {
    bufObj[key] = next;
    return;
  }
  const marker = "...[earlier output truncated]...\n";
  const bytes = Buffer.from(next);
  let start = bytes.length - MAX_OUTPUT_BYTES + Buffer.byteLength(marker);
  while ((bytes[start] & 0xc0) === 0x80) start++;
  bufObj[key] = marker + bytes.toString("utf8", start);
  bufObj.truncated = true;
}

function readJsonBody(req, maxBytes = 256 * 1024) {
  return new Promise((resolve) => {
    let raw = "";
    req.setEncoding("utf8");
    req.on("data", (c) => { raw += c; if (raw.length > maxBytes) req.destroy(); });
    req.on("end", () => {
      try { resolve(raw ? JSON.parse(raw) : {}); } catch { resolve({}); }
    });
    req.on("error", () => resolve({}));
  });
}

function sendJson(res, obj, code = 200) {
  const buf = Buffer.from(JSON.stringify(obj), "utf8");
  res.writeHead(code, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": String(buf.length),
    "Cache-Control": "no-store"
  });
  res.end(buf);
}

/**
 * Starts the Windows-local controlled execution HTTP server (binds strictly to 127.0.0.1).
 */
export function createLocalExecServer({
  port = 18928,
  token = "",
  getMounts = () => [],
  getConfig = () => ({ enabled: true, allowReadOnlyExec: false }),
  onJobEvent = null,
  getProjectPolicy = () => ({ blocked: [] }),
  spawnJob = spawn,
  stopTree = killProcessTree,
  confirmMs = 4000
} = {}) {
  const authToken = token || crypto.randomBytes(24).toString("hex");
  const jobs = new Map();
  const jobOrder = [];
  let cachedEnv = null;
  let cachedEnvAt = 0;
  let closing = false;

  function prepare(command, cwd) {
    const cfg = getConfig();
    if (closing || cfg?.enabled !== true) return { ok: false, error: "本机算力执行桥已关闭" };
    const safety = checkCommandSafety(command);
    if (!safety.ok) return safety;
    return resolveExecCwd(cwd, getMounts(), { allowReadOnly: cfg.allowReadOnlyExec === true, policy: getProjectPolicy() });
  }

  function authorizedDirs() {
    const policy = getProjectPolicy();
    return (getMounts() || []).filter((m) => m?.localPath && !projectExecError(policy, m.localPath))
      .map((m) => ({ name: m.name, localPath: m.localPath, remotePath: "/home/dev/win-mount/" + m.name, readOnly: Boolean(m.readOnly) }));
  }

  function pruneHistory() {
    while (jobOrder.length > MAX_JOB_HISTORY) {
      const index = jobOrder.findIndex((id) => jobs.get(id)?.status !== "running");
      if (index < 0) break;
      const [oldestId] = jobOrder.splice(index, 1);
      jobs.delete(oldestId);
    }
  }

  function summarizeJob(j, includeLogs = false, tailChars = 16000) {
    const base = {
      id: j.id,
      mode: j.mode,
      command: j.command,
      localCwd: j.localCwd,
      remotePath: j.remotePath,
      mountName: j.mountName,
      status: j.status,
      stopState: j.stopState || null,
      stopReason: j.stopReason || null,
      stopError: j.stopError || "",
      busy: j.status === "running",
      pid: j.pid || null,
      exitCode: j.exitCode,
      startedAt: j.startedAt,
      finishedAt: j.finishedAt,
      durationMs: (j.finishedAt || Date.now()) - j.startedAt,
      truncated: Boolean(j.truncated),
      stdoutBytes: Buffer.byteLength(j.stdout),
      stderrBytes: Buffer.byteLength(j.stderr)
    };
    if (includeLogs) {
      const lim = Math.max(1000, Math.min(MAX_OUTPUT_BYTES, Number(tailChars) || 16000));
      base.truncated ||= j.stdout.length > lim || j.stderr.length > lim;
      const tail = (s) => {
        const start = Math.max(0, s.length - lim);
        return s.slice(start + (start && /[\uDC00-\uDFFF]/.test(s[start]) ? 1 : 0));
      };
      base.stdout = tail(j.stdout);
      base.stderr = tail(j.stderr);
    }
    return base;
  }

  function spawnLocalJob({ command, resolved, mode = "sync", timeoutSec = DEFAULT_SYNC_TIMEOUT_SEC, envExtra = {} }) {
    const id = `job_${Date.now().toString(36)}_${crypto.randomBytes(3).toString("hex")}`;
    const shellEnv = {
      ...process.env,
      PYTHONIOENCODING: "utf-8",
      PYTHONUTF8: "1",
      FORCE_COLOR: "0",
      ...(envExtra && typeof envExtra === "object" ? envExtra : {})
    };
    // Ensure UTF-8 console output in PowerShell on Windows so Chinese/tqdm/PyTorch output never mojibakes
    let child;
    if (process.platform === "win32") {
      const prelude = "$ProgressPreference='SilentlyContinue'; $ErrorActionPreference='Continue'; [Console]::InputEncoding=[Text.Encoding]::UTF8; [Console]::OutputEncoding=[Text.Encoding]::UTF8; $OutputEncoding=[Text.Encoding]::UTF8; chcp 65001 > $null;\n";
      const encodedScript = Buffer.from(prelude + command, "utf16le").toString("base64");
      child = spawnJob("powershell.exe", ["-NoLogo", "-NoProfile", "-NonInteractive", "-OutputFormat", "Text", "-EncodedCommand", encodedScript], {
        cwd: resolved.localCwd,
        env: shellEnv,
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"]
      });
    } else {
      child = spawnJob("/bin/bash", ["-lc", command], {
        cwd: resolved.localCwd,
        env: shellEnv,
        detached: true,
        stdio: ["ignore", "pipe", "pipe"]
      });
    }

    const job = {
      id,
      mode,
      command,
      localCwd: resolved.localCwd,
      remotePath: resolved.remotePath,
      mountName: resolved.mountName,
      status: "running",
      pid: child.pid || null,
      exitCode: null,
      startedAt: Date.now(),
      finishedAt: null,
      stdout: "",
      stderr: "",
      truncated: false,
      child,
      timer: null,
      donePromise: null
    };

    jobs.set(id, job);
    jobOrder.push(id);
    pruneHistory();

    child.stdout.setEncoding("utf8").on("data", (d) => appendBounded(job, "stdout", d));
    child.stderr.setEncoding("utf8").on("data", (d) => appendBounded(job, "stderr", d));

    job.donePromise = new Promise((resolveDone) => {
      job.releaseCaller = resolveDone;
      job.closed = new Promise((resolve) => { job.confirmClose = resolve; });
      const finish = (status, code) => {
        if (job.status !== "running") return;
        if (job.timer) { clearTimeout(job.timer); job.timer = null; }
        job.status = status;
        job.exitCode = code;
        job.finishedAt = Date.now();
        job.child = null;
        if (!job.stopReason) { job.stopState = null; job.stopError = ''; }
        if (job.stopReason) {
          job.stopState = "confirmed";
          job.stopError = "";
          appendBounded(job, "stderr", "[stop] 已确认任务主进程退出\n");
        }
        job.confirmClose();
        pruneHistory();
        if (typeof onJobEvent === "function") {
          try { onJobEvent("finish", summarizeJob(job, false), Date.now()-cachedEnvAt < 60000 ? cachedEnv : null); } catch {}
        }
        resolveDone(job);
      };

      child.on("error", (err) => {
        appendBounded(job, "stderr", `\n[spawn error] ${String(err?.message || err)}\n`);
        if (!job.pid) finish("failed", -1);
      });
      child.once("exit", () => { job.exited = true; clearTimeout(job.timer); job.timer = null; });
      child.once("close", (code) => {
        if (job.stopReason === "timeout") finish("timeout", 124);
        else if (job.stopReason) finish("killed", -1);
        else finish(code === 0 ? "completed" : "failed", code ?? -1);
      });

      if (timeoutSec > 0) {
        const ms = Math.max(2, Math.min(mode === "sync" ? MAX_SYNC_TIMEOUT_SEC : 86400, timeoutSec)) * 1000;
        job.timer = setTimeout(() => { requestStop(job, "timeout"); }, ms);
      }
    });

    if (typeof onJobEvent === "function") {
      try { onJobEvent("start", summarizeJob(job, false)); } catch {}
    }
    return job;
  }

  function requestStop(job, reason) {
    if (job.stopping) return job.stopping;
    if (job.status !== "running") return Promise.resolve({ ok: true, alreadyStopped: true, job: summarizeJob(job) });
    clearTimeout(job.timer);
    job.timer = null;
    const exited = job.exited || job.child?.exitCode != null || job.child?.signalCode != null;
    if (!exited) job.stopReason ||= reason;
    job.stopState = "pending";
    job.stopError = "";
    appendBounded(job, "stderr", reason === "timeout" ? "\n[timeout] 已超时，等待退出确认\n" : "\n[stop] 请求终止，等待退出确认\n");
    job.stopping = (async () => {
      let timer;
      // PID reuse: never send another signal after exit, even if stdio hasn't closed.
      if (!exited) {
        try { Promise.resolve(stopTree(job.pid)).catch(() => {}); } catch {}
      }
      try {
        await Promise.race([job.closed, new Promise((resolve) => { timer = setTimeout(resolve, confirmMs); })]);
        if (job.status === "running") {
          job.stopState = "unconfirmed";
          job.stopError = "未确认进程退出，任务仍按运行中处理。请查看日志或重试终止。";
          appendBounded(job, "stderr", "[stop] " + job.stopError + "\n");
          job.releaseCaller(job); // bound sync callers without losing the child or close listener
          return { ok: false, error: job.stopError, job: summarizeJob(job) };
        }
        return { ok: true, alreadyStopped: !job.stopReason, job: summarizeJob(job) };
      } finally {
        clearTimeout(timer);
        job.stopping = null;
      }
    })();
    return job.stopping;
  }

  async function killJob(id) {
    const job = jobs.get(id);
    return job ? requestStop(job, "manual") : { ok: false, error: "未找到任务" };
  }

  async function killAllRunning() {
    const targets = [...jobs.values()].filter((j) => j.status === "running");
    const results = await Promise.all(targets.map((j) => requestStop(j, "manual")));
    const killed = results.filter((r) => r.ok && !r.alreadyStopped).length;
    const remaining = [...jobs.values()].filter((j) => j.status === "running").map((j) => j.id);
    return { ok: remaining.length === 0, killed, remaining, runningCount: remaining.length,
      ...(remaining.length ? { error: "仍有任务未确认退出" } : {}) };
  }

  function envSnapshot() {
    return cachedEnv ? { ...cachedEnv, authorizedDirs: authorizedDirs() } : null;
  }

  async function getEnvCached(force = false) {
    if (force || !cachedEnv || Date.now() - cachedEnvAt >= 60_000) {
      cachedEnv = await detectLocalComputeEnv();
      cachedEnvAt = Date.now();
    }
    return envSnapshot();
  }

  const server = http.createServer(async (req, res) => {
    try {
      const hdrTok = String(req.headers["x-cage-exec-token"] || "").trim();
      const bearer = String(req.headers.authorization || "").replace(/^Bearer\s+/i, "").trim();
      if ((hdrTok || bearer) !== authToken) {
        return sendJson(res, { ok: false, error: "Unauthorized" }, 401);
      }

      const urlObj = new URL(req.url, `http://127.0.0.1:${port}`);
      const pathname = urlObj.pathname;
      const cfg = getConfig() || { enabled: false, allowReadOnlyExec: false };
      const enabled = !closing && cfg.enabled === true;

      if (pathname === "/health" && req.method === "GET") {
        const runningCount = [...jobs.values()].filter((j) => j.status === "running").length;
        return sendJson(res, {
          ok: true,
          enabled,
          port,
          runningCount,
          totalJobs: jobs.size,
          authorizedCount: authorizedDirs().length
        });
      }

      if (pathname === "/env" && req.method === "GET") {
        const envInfo = await getEnvCached(urlObj.searchParams.get("refresh") === "1");
        return sendJson(res, { ...envInfo, enabled });
      }

      if (pathname === "/jobs" && req.method === "GET") {
        const list = [...jobOrder].reverse().map((id) => summarizeJob(jobs.get(id), false));
        return sendJson(res, { ok: true, enabled, jobs: list });
      }

      if (pathname.startsWith("/jobs/") && pathname.endsWith("/logs") && req.method === "GET") {
        const id = pathname.slice("/jobs/".length, -"/logs".length);
        const j = jobs.get(id);
        if (!j) return sendJson(res, { ok: false, error: "未找到该任务" }, 404);
        const tail = parseInt(urlObj.searchParams.get("tail") || "20000", 10) || 20000;
        return sendJson(res, { ok: true, job: summarizeJob(j, true, tail) });
      }

      if (pathname.startsWith("/jobs/") && pathname.endsWith("/kill") && req.method === "POST") {
        const id = pathname.slice("/jobs/".length, -"/kill".length);
        const r = await killJob(id);
        return sendJson(res, r, r.ok ? 200 : r.job ? 409 : 404);
      }

      if (pathname === "/kill-all" && req.method === "POST") {
        const result = await killAllRunning();
        return sendJson(res, result, result.ok ? 200 : 409);
      }

      if ((pathname === "/exec" || pathname === "/jobs/start") && req.method === "POST") {
        if (!enabled) {
          return sendJson(res, { ok: false, error: "本机算力执行桥已关闭：请在 Claude Cage「文件直连与同步 → 本机算力执行桥」中开启总开关" }, 403);
        }
        const body = await readJsonBody(req);
        const command = String(body.command || "").trim();
        const resolved = prepare(command, body.cwd);
        if (!resolved.ok) return sendJson(res, { ok: false, error: resolved.error }, 403);

        if (pathname === "/jobs/start") {
          const timeoutSec = Math.max(0, Math.min(86400, Number(body.timeoutSec || 0)));
          const job = spawnLocalJob({ command, resolved, mode: "background", timeoutSec });
          return sendJson(res, { ok: true, job: summarizeJob(job, false) });
        }

        const timeoutSec = Math.max(2, Math.min(MAX_SYNC_TIMEOUT_SEC, Number(body.timeoutSec) || DEFAULT_SYNC_TIMEOUT_SEC));
        const job = spawnLocalJob({ command, resolved, mode: "sync", timeoutSec });
        await job.donePromise;
        return sendJson(res, {
          ok: job.status === "completed",
          jobId: job.id,
          status: job.status, stopState: job.stopState || null, stopReason: job.stopReason || null,
          exitCode: job.exitCode,
          durationMs: (job.finishedAt || Date.now()) - job.startedAt,
          localCwd: job.localCwd,
          remotePath: job.remotePath,
          stdout: job.stdout,
          stderr: job.stderr,
          truncated: job.truncated
        });
      }

      sendJson(res, { ok: false, error: "Not Found" }, 404);
    } catch (err) {
      sendJson(res, { ok: false, error: String(err?.message || err) }, 500);
    }
  });

  return {
    server,
    port,
    token: authToken,
    listen: () => new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(port, "127.0.0.1", () => {
        server.removeListener("error", reject);
        resolve(server.address());
      });
    }),
    close: async () => {
      closing = true;
      const result = await killAllRunning();
      if (!result.ok) return result;
      try { server.closeAllConnections?.(); } catch {}
      await new Promise((resolve) => server.close(() => resolve()));
      return result;
    },
    authorizedDirs,
    envSnapshot,
    listJobs: () => [...jobOrder].reverse().map((id) => summarizeJob(jobs.get(id), false)),
    getJobLogs: (id, tail = 20000) => {
      const j = jobs.get(id);
      return j ? { ok: true, job: summarizeJob(j, true, tail) } : { ok: false, error: "未找到该任务" };
    },
    killJob,
    killAllRunning,
    getEnv: (force = false) => getEnvCached(force),
    runSyncDirect: async ({ command, cwd, timeoutSec = 30 }) => {
      const resolved = prepare(command, cwd);
      if (!resolved.ok) return { ok: false, error: resolved.error };
      const job = spawnLocalJob({ command, resolved, mode: "sync", timeoutSec });
      await job.donePromise;
      return {
        ok: job.status === "completed",
        jobId: job.id,
        status: job.status, stopState: job.stopState || null, stopReason: job.stopReason || null,
        exitCode: job.exitCode,
        durationMs: (job.finishedAt || Date.now()) - job.startedAt,
        localCwd: job.localCwd,
        remotePath: job.remotePath,
        stdout: job.stdout,
        stderr: job.stderr
      };
    }
  };
}
