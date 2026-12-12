import http from "node:http";
import { createTimeline, optionalScore, mountSummary } from './health-timeline.mjs';
import { verifyTree } from './tools/installer.mjs';
import { inspectBuild } from './build-info.mjs';
import { exitWhenIdle, hasActiveJobs } from './exit-guard.mjs';
import { authorizationObservation, observation, seatObservation } from './collab/read-only.mjs';
import { withProjectUpdate, commitProjects, parseProjects, parseMounts } from './collab/project-policy.mjs';
import { emptyMappings, withSettingsLock, connectionKey, connectionUpdate, parseConnection, readSettings, atomicSettings, canChangeConnection, policyCompatible } from './connection-policy.mjs';
import net from "node:net";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";
import { spawn, execFile, execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { WebSocketServer } from "ws";
import { getLicenseStatus, activateLicenseKey, clearLicenseKey } from "./license.mjs";
import * as mountClient from "./mount-client.mjs";
const { ensureMountDaemon, getMountDaemonStatus, stopMountDaemon, unmountViaDaemon } = mountClient;
import { listBindings, resetBinding } from "./collab/identity.mjs";
import { createFileChannel } from "./file-channel.mjs";
import { attachBrowserInput, browserInputCommand } from "./browser-input.mjs";
import { createAccountManager, ACTIVE_ENV_SOURCE_CMD } from "./claude-accounts.mjs";
import { createAccountChanges } from "./account-changes.mjs";
import * as authProbe from "./collab/cage-auth-probe.mjs";
const { writeAccountStatusSnapshot } = authProbe;
import { createDoctorAndMcp, parseLastJsonLine } from "./cage-doctor-mcp.mjs";
import { encodeClaudeProjectDir, isSafeMemoryPath, sanitizeMemoryFilename, isSafeCageUploadPath } from "./public/cli-helpers.mjs";
import { imageFormat as detectImageFormat } from "./public/cli-image-privacy.mjs";
import { createImageUploads } from "./cli-image-upload.mjs";
import { isWindowsPath, planLocalMount, resolveRemoteToLocalMeta, verifyLocalDirectory, stripSurroundingQuotes } from "./workspace-local.mjs";
import { createLocalExecBridge, createLocalExecBackend, setProjectExecDenied, affectedComputeJobs, getProjectExecPolicy, planProjectExec } from "./local-exec-bridge.mjs";
import { projectExecError } from "./win-local-exec.mjs";
import { createWorkspaceFsActions, resolveMountedWindowsPath, validateRemoteWorkspacePath } from "./workspace-fs.mjs";

import {partition} from './state-store.mjs';
import {createOperations,jsonRequest,localRequest,takeOptions} from './operations.mjs';
const integrationOptions=takeOptions(process.env);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
let PORT = Number(process.env.CAGE_UI_PORT || 18924);
const HOST = "127.0.0.1";

const APP_DATA_DIR = process.env.CAGE_APP_DATA_DIR || path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), ".claude-cage"), "ClaudeCage");
if (!fs.existsSync(APP_DATA_DIR)) fs.mkdirSync(APP_DATA_DIR, { recursive: true });
const runningBuild = inspectBuild(__dirname);
const scope = partition(APP_DATA_DIR);
const health = createTimeline(APP_DATA_DIR, Date.now, scope?.id ?? "unconfigured");
const readScore = optionalScore();
const APP_CFG_FILE = path.join(APP_DATA_DIR, "app-config.json");
const PROJECTS_FILE = path.join(APP_DATA_DIR, "projects.json");
const CLI_MEMORY_FILE = path.join(APP_DATA_DIR, "cli-memory.json");
const SYNC_ITEMS_FILE = path.join(APP_DATA_DIR, "sync-projects.json");
const LIVE_MOUNTS_FILE = path.join(APP_DATA_DIR, "live-mounts.json");
const COLLAB_PROJECTS_FILE = path.join(APP_DATA_DIR, "collab-projects.json");
const COLLAB_BINDINGS_DIR = path.join(APP_DATA_DIR, "collab-bindings");
const ACP_ENDPOINT_FILE = path.join(APP_DATA_DIR, "acp-endpoint.json");
const COLLAB_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Publish local ACP endpoint descriptor so AgentCollab can one-click add Cage-Claude without manual path entry
function writeAcpEndpointDescriptor() {
  try {
    const acpScript = path.join(__dirname, "collab", "cage-acp.mjs");
    if (fs.existsSync(acpScript)) {
      fs.writeFileSync(ACP_ENDPOINT_FILE, JSON.stringify({
        name: "Cage-Claude",
        kind: "acp",
        command: process.execPath,
        args: [acpScript],
        env: { CAGE_PINNED_MEMBER: "1" },
        updatedAt: Date.now()
      }, null, 2), "utf8");
    }
  } catch {}
}

function loadLiveMounts() {
  return parseMounts(readSettings(LIVE_MOUNTS_FILE));
}
function saveLiveMounts(list, expected) {
  if (!settingsCurrent()) throw Error('连接已变化');
  return atomicSettings(LIVE_MOUNTS_FILE, expected, list);
}

let mountChanging = false;
async function changeMount(work) {
  if (mountChanging) return { ok: false, status: 409, error: "挂载操作中，请稍后复查" };
  mountChanging = true;
  try {
    if (!settingsCurrent()) return {ok:false,status:409,error:'连接配置已变化，请重新打开 Cage'};
    return await withSettingsLock(APP_DATA_DIR,'live-mounts.lock',work);
  }
  catch { return { ok: false, unknown: true, status: 503, error: "挂载操作结果未知，请复查配置与远端状态" }; }
  finally { mountChanging = false; }
}

function mountJobsBusy() {
  const jobs = localExecBridge.listJobs();
  return hasActiveJobs(jobs);
}

function syncQuotaSnapshot(quotaObj) {
  if (!quotaObj || typeof quotaObj !== "object") return;
  try {
    if (typeof authProbe.updateAccountQuotaSnapshot === "function") {
      authProbe.updateAccountQuotaSnapshot(APP_DATA_DIR, {
        supported: quotaObj.supported === true,
        activeId: String(quotaObj.accountId || quotaObj.activeId || "default"),
        fiveHourPercent: quotaObj.fiveHour?.percent ?? quotaObj.fiveHourPercent ?? null,
        fiveHourResetsAt: quotaObj.fiveHour?.resetsAt ?? quotaObj.fiveHourResetsAt ?? null,
        sevenDayPercent: quotaObj.sevenDay?.percent ?? quotaObj.sevenDayPercent ?? null,
        sevenDayResetsAt: quotaObj.sevenDay?.resetsAt ?? quotaObj.sevenDayResetsAt ?? null,
        fetchedAt: quotaObj.fetchedAt,
      });
    }
  } catch {}
}

function syncCollabStateSnapshot(patch) {
  try {
    if (typeof authProbe.writeCollabStateSnapshot === "function") {
      authProbe.writeCollabStateSnapshot(APP_DATA_DIR, patch);
    }
  } catch {}
}

function deriveSeatHolder(seat) {
  if (!seat || typeof seat !== "object") return "idle";
  if (seat.collabBusy) return "collab";
  if (seat.ptyClaudeBusy) return "pty";
  if (seat.desktopRunning || seat.desktopStarting) return "desktop";
  if (seat.localVmActive) return "local-vm";
  if (seat.strayClaudeRunning) return "stray";
  return "idle";
}

function enrichSeatStatus(rawSeat) {
  if (!rawSeat || typeof rawSeat !== "object" || Object.keys(rawSeat).length === 0) return null;
  const holder = deriveSeatHolder(rawSeat);
  const anyBusy = typeof rawSeat.anyBusy === "boolean"
    ? rawSeat.anyBusy
    : Boolean(rawSeat.collabBusy || rawSeat.ptyClaudeBusy || rawSeat.desktopRunning || rawSeat.desktopStarting || rawSeat.strayClaudeRunning || rawSeat.localVmActive);
  return {
    ...rawSeat,
    anyBusy,
    holder,
    checkedAt: Number(rawSeat.checkedAt || Date.now()),
  };
}

function loadCollabAllowlist() {
  return parseProjects(readSettings(COLLAB_PROJECTS_FILE));
}

function findDeepestLiveMountForRealPath(real, mounts) {
  const targetLower = real.toLowerCase();
  let best = null;
  for (const m of mounts) {
    if (!m || typeof m.localPath !== "string" || !path.isAbsolute(m.localPath) || !fs.existsSync(m.localPath)) {
      continue;
    }
    let mountReal;
    try {
      mountReal = fs.realpathSync.native(m.localPath);
    } catch {
      continue;
    }
    const mountLower = mountReal.toLowerCase();
    const prefix = mountLower.endsWith(path.sep) ? mountLower : mountLower + path.sep;
    if (targetLower === mountLower || targetLower.startsWith(prefix)) {
      const rel = path.relative(mountReal, real);
      const relParts = rel ? rel.split(/[\\/]+/).filter(Boolean) : [];
      if (relParts.includes("..")) continue;
      if (!best || mountReal.length > best.mountReal.length) {
        best = { mount: m, mountReal, relPosix: relParts.join("/"), ambiguous: false };
      } else if (mountReal.length === best.mountReal.length) {
        best.ambiguous = true;
      }
    }
  }
  return best;
}

function mappedProjects(entries) {
  const mounts = loadLiveMounts();
  const remoteEntries = [];
  for (const ent of entries) {
    if (!ent.path || !fs.existsSync(ent.path)) throw new Error(`目录不存在：${ent.path}`);
    const real = fs.realpathSync.native(ent.path);
    const best = findDeepestLiveMountForRealPath(real, mounts);
    if (!best || best.ambiguous || !best.mount.name || /[/\\]/.test(best.mount.name) || best.mount.name === "." || best.mount.name === "..") {
      throw new Error(`目录必须先在「本机直连挂载」中唯一挂载：${real}`);
    }
    const mode = ent.mode === "rw" ? "rw" : "ro";
    if (mode === "rw" && best.mount.readOnly) {
      throw new Error(`挂载目录「${best.mount.name}」当前是只读挂载，不能授权可读写模式`);
    }
    const remotePath = `/home/dev/win-mount/${best.mount.name}${best.relPosix ? "/" + best.relPosix : ""}`;
    remoteEntries.push({ path: remotePath, mode, localExec: Boolean(ent.localExec && mode === "rw") });
  }
  return remoteEntries;
}

async function syncRemoteCollabAllowlist(entries) {
  const remoteEntries = mappedProjects(entries);
  const b64 = Buffer.from(JSON.stringify(remoteEntries, null, 2) + "\n", "utf8").toString("base64");
  const r = await sshRun(
    `sudo -n mkdir -p /etc/claude-cage && printf '%s' ${shellQuote(b64)} | base64 -d | sudo -n tee /etc/claude-cage/collab-projects.json >/dev/null && sudo -n chown root:root /etc/claude-cage/collab-projects.json && sudo -n chmod 0644 /etc/claude-cage/collab-projects.json`,
    12000
  );
  if (!r.ok) throw new Error((r.stderr || r.stdout || "同步远端白名单失败").trim());
  return remoteEntries;
}

function resolveAndEnsureLocalWorkspace(opts) {
  return changeMount(() => resolveLocalMount(opts));
}

async function resolveLocalMount({ localPath, name = "", readOnly = false } = {}) {
  if (CONN_MODE !== "vps") {
    return { ok: false, error: "本地直连挂载仅用于远程 VPS 模式（本地 VM 请在「本地磁盘挂载」配置 HGFS）" };
  }
  const verified = verifyLocalDirectory(localPath);
  if (!verified.ok) return { ok: false, error: verified.error };

  const original = readSettings(LIVE_MOUNTS_FILE);
  const list = parseMounts(original);
  const plan = planLocalMount(verified.localPath, list, { preferredName: name, readOnly });
  if (!plan.ok) return { ok: false, error: plan.error };

  let changedList = false;
  if (!plan.reused) {
    list.push({ id: `lm_${Date.now()}`, name: plan.mountName, localPath: plan.localPath, readOnly: plan.readOnly });
    changedList = true;
  } else if (plan.upgradeToRw && plan.mount) {
    plan.mount.readOnly = false;
    changedList = true;
  }
  const previous = parseMounts(original);
  const owner = await ensureMountDaemon({ensureMounted:false});
  if (!policyCompatible(owner) || owner.busy || !settingsCurrent()) return {ok:false,error:'挂载后台或连接身份未确认'};
  const written = changedList ? saveLiveMounts(list,original) : original;

  // CRITICAL: reuse: true preserves active FUSE mount & flushes VFS cache via SIGHUP (zero interruption to running Claude sessions!)
  const resMount = await ensureLiveWinMount({ reuse: true, instanceId:owner.instanceId });
  if (!resMount.ok || !resMount.mounted) {
    if (changedList) atomicSettings(LIVE_MOUNTS_FILE,written,previous);
    return {
      ok: false,
      error: resMount.error || "建立本机直连挂载失败",
      mounts: loadLiveMounts().map((m) => ({ ...m, remotePath: `/home/dev/win-mount/${m.name}` }))
    };
  }
  // Ensure the new folder is immediately visible inside /home/dev/win-mount without unmounting
  const visible = await sshRun(`test -d ${shellQuote(plan.remotePath)}`, 6000);
  if (!visible.ok || !settingsCurrent() || readSettings(LIVE_MOUNTS_FILE) !== written) {
    if (changedList && readSettings(LIVE_MOUNTS_FILE) === written) atomicSettings(LIVE_MOUNTS_FILE,written,previous);
    return { ok: false, unknown: true, error: "未能核实远端目录，请复查挂载" };
  }
  await trustClaudeWorkspaceDir(plan.remotePath).catch(() => {});

  const projDisplayName = plan.isSubdir
    ? `⚡ ${path.win32.basename(plan.localPath)}`
    : `⚡ ${plan.mountName}`;
  if (!projects.some((p) => p.path === plan.remotePath)) {
    projects.push({
      id: `p_${Date.now()}_${Math.random().toString(36).slice(2, 5)}`,
      name: projDisplayName,
      path: plan.remotePath,
      localPath: plan.localPath,
      pinned: false
    });
    saveProjects();
  }

  const liveMounts = loadLiveMounts().map((m) => ({ ...m, remotePath: `/home/dev/win-mount/${m.name}` }));
  return {
    ok: true,
    mounted: resMount.mounted,
    reused: plan.reused,
    isSubdir: plan.isSubdir,
    mountName: plan.mountName,
    localPath: plan.localPath,
    remotePath: plan.remotePath,
    readOnly: plan.upgradeToRw ? false : plan.readOnly,
    mounts: liveMounts,
    projects: buildEnrichedProjects(liveMounts)
  };
}

function buildEnrichedProjects(liveMounts = null) {
  const mounts = liveMounts || loadLiveMounts();
  return projects
    .filter((x) => CONN_MODE !== "vps" || !String(x.path || "").startsWith("/mnt/hgfs"))
    .map((x) => {
      const base = x.id === "p_home" ? { ...x, name: CONN_MODE === "vps" ? "云端主目录 (~)" : "虚拟机主目录 (~)" } : { ...x };
      const meta = resolveRemoteToLocalMeta(base.path, mounts);
      if (meta) {
        return { ...base, ...meta };
      }
      return base;
    });
}

async function ensureLiveWinMount({ reuse = false, instanceId } = {}) {
  const mounts = loadLiveMounts();
  if (mounts.length === 0) return { ok: true, mounted: false, mounts: [] };
  if (!reuse && mountJobsBusy()) return { ok: false, status: 409, error: "有执行任务，拒绝重新挂载" };
  const r = await ensureMountDaemon({ ensureMounted: true, reuse, instanceId });
  return { ...r, ok: r.ok === true && r.mounted === true, mounted: r.mounted === true, mounts };
}

async function removeLiveMount(id, instanceId) {
  if (CONN_MODE !== "vps" || !id) return { ok: false, status: 400, error: "无效的直连挂载" };
  const original = readSettings(LIVE_MOUNTS_FILE);
  const list = loadLiveMounts();
  const next = list.filter(m => m.id !== id);
  if (next.length !== list.length - 1) return { ok: false, status: 409, error: "挂载已变化，请复查" };
  if (mountJobsBusy()) return { ok: false, status: 409, error: "有执行任务，拒绝卸载" };
  const r = await unmountViaDaemon({ checkOnly: next.length > 0, instanceId });
  if (!r.ok) return r;
  if (mountJobsBusy() || JSON.stringify(loadLiveMounts()) !== JSON.stringify(list)) {
    return { ok: false, status: 409, error: "任务或挂载已变化，未更改目录配置，请复查" };
  }
  saveLiveMounts(next, original);
  return { ok: true, unmounted: !next.length, mounted: next.length > 0 && r.mounted === true,
    mounts: next.map(m => ({ ...m, remotePath: "/home/dev/win-mount/" + m.name })) };
}

function loadSyncItems() {
  try {
    if (fs.existsSync(SYNC_ITEMS_FILE)) {
      const a = JSON.parse(fs.readFileSync(SYNC_ITEMS_FILE, "utf8"));
      if (Array.isArray(a)) return a;
    }
  } catch {}
  return [];
}
function saveSyncItems(items) {
  try { fs.writeFileSync(SYNC_ITEMS_FILE, JSON.stringify(items, null, 2), "utf8"); } catch {}
}

function syncPushProject(localPath, remotePath) {
  return new Promise((resolve) => {
    const tar = spawn("tar.exe", [
      "--exclude=.git", "--exclude=node_modules", "--exclude=__pycache__",
      "--exclude=.venv", "--exclude=dist", "--exclude=build",
      "-czf", "-", "-C", localPath, "."
    ], { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    const ssh = spawn("ssh", [
      "-T", ...SSH_BASE_ARGS,
      `mkdir -p ${shellQuote(remotePath)} && tar -xzf - -C ${shellQuote(remotePath)}`
    ], { windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });

    let errTxt = "";
    tar.stderr.on("data", (d) => { errTxt += d.toString(); });
    ssh.stderr.on("data", (d) => { errTxt += d.toString(); });
    tar.stdout.pipe(ssh.stdin);
    ssh.on("close", (code) => resolve({ ok: code === 0, error: code === 0 ? "" : (errTxt.trim() || `SSH exit ${code}`) }));
    ssh.on("error", (e) => resolve({ ok: false, error: String(e.message) }));
  });
}

function syncPullProject(localPath, remotePath) {
  return new Promise((resolve) => {
    try { fs.mkdirSync(localPath, { recursive: true }); } catch {}
    const ssh = spawn("ssh", [
      "-T", ...SSH_BASE_ARGS,
      `tar --exclude=.git --exclude=node_modules --exclude=__pycache__ --exclude=.venv -czf - -C ${shellQuote(remotePath)} .`
    ], { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    const tar = spawn("tar.exe", ["-xzf", "-", "-C", localPath], { windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });

    let errTxt = "";
    ssh.stderr.on("data", (d) => { errTxt += d.toString(); });
    tar.stderr.on("data", (d) => { errTxt += d.toString(); });
    ssh.stdout.pipe(tar.stdin);
    tar.on("close", (code) => resolve({ ok: code === 0, error: code === 0 ? "" : (errTxt.trim() || `TAR exit ${code}`) }));
    tar.on("error", (e) => resolve({ ok: false, error: String(e.message) }));
  });
}

function loadCliMemory() {
  const def = { meta: {}, lastSessionId: "", lastMode: "chat" };
  try {
    if (fs.existsSync(CLI_MEMORY_FILE)) {
      const d = JSON.parse(fs.readFileSync(CLI_MEMORY_FILE, "utf8"));
      return { ...def, ...d, meta: (d && typeof d.meta === "object" && d.meta) ? d.meta : {} };
    }
  } catch {}
  return def;
}
let cliMemory = loadCliMemory();
function saveCliMemory() {
  try { fs.writeFileSync(CLI_MEMORY_FILE, JSON.stringify(cliMemory, null, 2), "utf8"); } catch {}
}

function detectVmrun() {
  const candidates = [
    "C:\\Program Files (x86)\\VMware\\VMware Workstation\\vmrun.exe",
    "C:\\Program Files\\VMware\\VMware Workstation\\vmrun.exe",

  ];
  for (const c of candidates) if (fs.existsSync(c)) return c;
  try {
    const out = execFileSync("powershell.exe", [
      "-NoProfile", "-Command",
      "(Get-ItemProperty 'HKLM:\\SOFTWARE\\WOW6432Node\\VMware, Inc.\\VMware Workstation' -ErrorAction SilentlyContinue).InstallPath"
    ], { encoding: "utf8", timeout: 4000, windowsHide: true }).trim();
    if (out && fs.existsSync(path.join(out, "vmrun.exe"))) return path.join(out, "vmrun.exe");
  } catch {}
  return "vmrun.exe";
}

function detectKitDir() {
  const bundled = path.resolve(path.join(__dirname, "..", "vm-scripts"));
  if (fs.existsSync(path.join(bundled, "02-apply-node.sh"))) return bundled;
  const parent = path.resolve(path.join(__dirname, ".."));
  if (fs.existsSync(path.join(parent, "02-apply-node.sh"))) return parent;
  return APP_DATA_DIR;
}

function loadAppConfig() {
  const defaults = {
    connectionMode: "vmware",
    vmxPath: "", vmIp: "",
    sshPort: 22,
    vmUser: "dev",
    sshKey: "",
    vmrunExe: settingsBytes===null ? '' : detectVmrun(),
    exitPolicy: "shutdown"
  };
  if (settingsBytes === null) return defaults;
  return { ...defaults, ...parseConnection(settingsBytes) };
}

let settingsBytes = readSettings(APP_CFG_FILE);
let appCfg = loadAppConfig();
function settingsCurrent() {
  try { return readSettings(APP_CFG_FILE) === settingsBytes; } catch { return false; }
}
let KIT_DIR = detectKitDir();
let NODE_ENV_PATH = fs.existsSync(path.join(KIT_DIR, "node.env"))
  ? path.join(KIT_DIR, "node.env")
  : path.join(APP_DATA_DIR, "node.env");
let APPLY_SH_PATH = path.join(KIT_DIR, "02-apply-node.sh");
let CUSTOM_OUTBOUND_PATH = path.join(KIT_DIR, "outbound-custom.json");

const configured = c => !!(connectionKey(c) && c.vmIp && c.sshKey?.trim() && (c.connectionMode === 'vps' || c.vmxPath?.trim()));
const connectionReady = configured(appCfg);
let CONN_MODE = appCfg.connectionMode || "vmware";
let VM_IP = appCfg.vmIp;
let SSH_PORT = Number(appCfg.sshPort || 22);
let VM_USER = appCfg.vmUser;
let SSH_KEY = appCfg.sshKey;
let VMX_PATH = appCfg.vmxPath;
let VMRUN_EXE = appCfg.vmrunExe || (connectionReady ? detectVmrun() : '');
let SSH_BASE_ARGS = [];
const fileChannel = createFileChannel(() => SSH_BASE_ARGS);

function rebuildSshArgs() {
  fileChannel.close();
  const keyArgs = SSH_KEY ? ["-i", SSH_KEY] : [];
  SSH_BASE_ARGS = [
    ...keyArgs,
    "-p", String(SSH_PORT || 22),
    "-o", "BatchMode=yes",
    "-o", "ConnectTimeout=6",
    "-o", "ServerAliveInterval=30",
    "-o", "StrictHostKeyChecking=yes", "-o", "UpdateHostKeys=no",
    "-o", "IdentitiesOnly=yes", "-o", "ForwardAgent=no",
    `${VM_USER}@${VM_IP}`
  ];
}
rebuildSshArgs();

async function saveAppConfig(next, configResponse) {
  const bytes = settingsBytes;
  if (bytes !== null) {
    try { const parsed = JSON.parse(bytes.replace(/^﻿/,'')); if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw Error(); }
    catch { return {ok:false, error:'连接配置损坏，未覆盖，请先核对原文件'}; }
  }
  const config = { ...appCfg, ...next };
  if (!configured(config) || !settingsCurrent()) return {ok:false,error:'请填写有效主机、密钥和连接参数。本地模式还需要 VMX 文件。'};
  const changed = connectionKey(config) !== connectionKey(appCfg) || ['localVmIp','localVmKey'].some(k=>(config[k]||'')!==(appCfg[k]||''));
  if (!changed) {
    settingsBytes = atomicSettings(APP_CFG_FILE, bytes, config);
    appCfg = config;
    return {ok:true, config, restart:false};
  }
  const busy = () => shuttingDown || !settingsCurrent() || settingsBytes !== bytes || activeHandlers !== 1 || activeUiClients.size > 1 ||
    [...openResponses].some(r => !activeUiClients.has(r) && r !== configResponse) ||
    accountChanges.busy() || accountManager.isBusy() || mountChanging || localVmJob.busy || localVmStartedBySession ||
    vncTunnelProc || browserTunnelProc || vncTunnelStarting || browserTunnelStarting ||
    [...sessions.values()].some(s => s.alive) || [wssPty,wssDesktop,wssBrowser].some(w => w.clients.size) ||
    mountJobsBusy() || !emptyMappings(APP_DATA_DIR) || ['collab-projects.lock','live-mounts.lock'].some(n => fs.existsSync(path.join(APP_DATA_DIR,n)));
  const ready = await canChangeConnection({busy, initial:bytes === null, readDaemon:getMountDaemonStatus,
    readSeat:async () => {
      const r = await sshRun('/usr/local/libexec/claude-cage-seat status',6000);
      return r.ok ? JSON.parse(r.stdout) : null;
    }});
  if (!ready || busy()) return {ok:false, error:'连接未更改。请在原主机空闲、授权和任务结束、移除原映射及项目授权、停止独立后台后再试。状态未知时不切换。'};
  // Close admission synchronously. Never retarget a running executor, a PTY, or an OAuth session.
  shuttingDown = true;
  try {
    if (localExecBackend.isLocal() && (await localExecBridge.cleanup())?.ok !== true) throw Error('算力桥停止未确认，请核对后重启');
    if (!emptyMappings(APP_DATA_DIR) || !settingsCurrent() || ['collab-projects.lock','live-mounts.lock'].some(n => fs.existsSync(path.join(APP_DATA_DIR,n)))) throw Error('挂载或连接配置发生变化，未保存');
    authProbe.invalidateConnectionSnapshots(APP_DATA_DIR);
    settingsBytes = atomicSettings(APP_CFG_FILE,bytes,config);
    return {ok:true,config,restart:true};
  } catch (e) { shuttingDown=false; throw e; }
}

const PTY_BRIDGE_PY = `#!/usr/bin/env python3
import argparse, base64, fcntl, json, os, pty, select, signal, struct, sys, termios, time
LOCK_DIR = "/run/claude-cage"
TRANSITION_LOCK = os.path.join(LOCK_DIR, "transition.lock")
COLLAB_LOCK = os.path.join(LOCK_DIR, "collab.lock")
PTY_CLAUDE_LOCK = os.path.join(LOCK_DIR, "pty-claude.lock")
LOCAL_VM_FLAG = os.path.join(LOCK_DIR, "local-vm-active")
def set_ws(fd, r, c):
    try: fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", r, c, 0, 0))
    except Exception: pass
def flock_is_held(p):
    if not os.path.exists(p): return False
    fd = os.open(p, os.O_CREAT | os.O_RDWR, 0o600)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        fcntl.flock(fd, fcntl.LOCK_UN)
        return False
    except BlockingIOError:
        return True
    finally:
        os.close(fd)
def acquire_claude_pty_seat():
    os.makedirs(LOCK_DIR, mode=0o700, exist_ok=True)
    tfd = os.open(TRANSITION_LOCK, os.O_CREAT | os.O_RDWR, 0o600)
    try:
        deadline = time.monotonic() + 10.0
        while True:
            try: fcntl.flock(tfd, fcntl.LOCK_EX | fcntl.LOCK_NB); break
            except BlockingIOError:
                if time.monotonic() >= deadline: return None, "会话状态切换中，请稍后重试"
                time.sleep(0.05)
        if os.path.exists(LOCAL_VM_FLAG): return None, "本地 VM 正在运行，禁止并发启动云端 Claude"
        if flock_is_held(COLLAB_LOCK): return None, "Cage Collab 正在执行协同任务，拒绝启动终端 Claude（不会中断协同任务）"
        pfd = os.open(PTY_CLAUDE_LOCK, os.O_CREAT | os.O_RDWR, 0o600)
        pdeadline = time.monotonic() + 2.0
        while True:
            try: fcntl.flock(pfd, fcntl.LOCK_EX | fcntl.LOCK_NB); break
            except BlockingIOError:
                if time.monotonic() >= pdeadline:
                    os.close(pfd)
                    return None, "已有其他 Claude CLI 终端正在运行"
                time.sleep(0.05)
        os.ftruncate(pfd, 0); os.lseek(pfd, 0, os.SEEK_SET)
        os.write(pfd, json.dumps({"pid": os.getpid(), "ts": time.time(), "kind": "pty"}).encode())
        return pfd, ""
    finally:
        os.close(tfd)
def main():
    p = argparse.ArgumentParser()
    p.add_argument("--cwd", default="/home/dev")
    p.add_argument("--cols", type=int, default=120)
    p.add_argument("--rows", type=int, default=34)
    p.add_argument("--claude-seat", action="store_true")
    p.add_argument("cmd", nargs=argparse.REMAINDER)
    a = p.parse_args()
    cmd = a.cmd[1:] if a.cmd and a.cmd[0] == "--" else (a.cmd or ["/bin/bash", "-l"])
    cwd = a.cwd if os.path.isdir(a.cwd) else "/home/dev"
    seat_fd = None
    if a.claude_seat:
        seat_fd, err = acquire_claude_pty_seat()
        if seat_fd is None:
            msg = ("\\r\\n[SEAT-BUSY] " + err + "\\r\\n").encode("utf-8")
            sys.stdout.write(json.dumps({"t": "o", "d": base64.b64encode(msg).decode("ascii")}, separators=(",", ":")) + "\\n")
            sys.stdout.write(json.dumps({"t": "x", "code": 1}, separators=(",", ":")) + "\\n")
            sys.stdout.flush()
            return
    pid, mfd = pty.fork()
    if pid == 0:
        if seat_fd is not None:
            try: os.close(seat_fd)
            except Exception: pass
        os.chdir(cwd)
        env = os.environ.copy()
        env["TERM"] = "xterm-256color"
        env["COLORTERM"] = "truecolor"
        env["LANG"] = "en_US.UTF-8"
        lb = "/home/dev/.local/bin"
        if lb not in env.get("PATH", ""): env["PATH"] = lb + ":" + env.get("PATH", "/usr/local/bin:/usr/bin:/bin")
        os.execvpe(cmd[0], cmd, env); os._exit(127)
    set_ws(mfd, a.rows, a.cols)
    sfd = sys.stdin.fileno(); buf = b""; alive = True
    pending_writes = []
    def emit(o):
        nonlocal alive
        try: sys.stdout.write(json.dumps(o, separators=(",", ":")) + "\\n"); sys.stdout.flush()
        except BrokenPipeError: alive = False
    def flush_pending():
        now = time.monotonic()
        due = [item for item in pending_writes if item[0] <= now]
        if due:
            due.sort(key=lambda x: x[0])
            pending_writes[:] = [item for item in pending_writes if item[0] > now]
            for _, payload in due:
                if payload:
                    try: os.write(mfd, payload)
                    except OSError: return False
        return True
    try:
        while alive:
            if not flush_pending(): break
            wait_s = 0.25
            if pending_writes:
                nxt = min(item[0] for item in pending_writes) - time.monotonic()
                wait_s = max(0.01, min(0.25, nxt))
            try: rl, _, _ = select.select([mfd, sfd], [], [], wait_s)
            except InterruptedError: continue
            except Exception: break
            if mfd in rl:
                try:
                    d = os.read(mfd, 16384)
                    if not d: break
                    emit({"t": "o", "d": base64.b64encode(d).decode("ascii")})
                except OSError: break
            if sfd in rl:
                try:
                    ch = os.read(sfd, 16384)
                    if not ch: break
                    buf += ch
                    while b"\\n" in buf:
                        ln, buf = buf.split(b"\\n", 1); ln = ln.strip()
                        if not ln: continue
                        try: msg = json.loads(ln.decode("utf-8"))
                        except Exception: continue
                        mt = msg.get("t")
                        if mt == "i":
                            raw = base64.b64decode(msg.get("d", ""))
                            if raw: os.write(mfd, raw)
                        elif mt == "p":
                            raw = base64.b64decode(msg.get("d", ""))
                            if raw: os.write(mfd, raw)
                            if msg.get("submit", True):
                                dms = max(60, min(1500, int(msg.get("delay_ms", 180))))
                                sub = base64.b64decode(msg.get("s", "")) if msg.get("s") else b"\\r"
                                pending_writes.append((time.monotonic() + dms / 1000.0, sub))
                        elif mt == "seq":
                            steps = msg.get("steps") or []
                            base_t = time.monotonic()
                            acc_ms = 0
                            for st_item in steps:
                                if not isinstance(st_item, dict): continue
                                acc_ms += max(0, min(2000, int(st_item.get("delay_ms", 0))))
                                raw = base64.b64decode(st_item.get("d", ""))
                                if not raw: continue
                                if acc_ms == 0:
                                    os.write(mfd, raw)
                                else:
                                    pending_writes.append((base_t + acc_ms / 1000.0, raw))
                        elif mt == "r":
                            set_ws(mfd, max(5, int(msg.get("r", 34))), max(20, int(msg.get("c", 120))))
                            try: os.kill(pid, signal.SIGWINCH)
                            except Exception: pass
                except OSError: break
            if not flush_pending(): break
            wp, st = os.waitpid(pid, os.WNOHANG)
            if wp == pid:
                emit({"t": "x", "code": os.waitstatus_to_exitcode(st) if hasattr(os, "waitstatus_to_exitcode") else 0})
                break
    finally:
        try: os.kill(pid, signal.SIGTERM)
        except Exception: pass
        try: os.close(mfd)
        except Exception: pass
        if seat_fd is not None:
            try: os.close(seat_fd)
            except Exception: pass
if __name__ == "__main__": main()
`;

function launchViaShell(targetPath) {
  spawn("C:/Windows/explorer.exe", [targetPath], { detached: true, stdio: "ignore" }).unref();
}

function execAsync(file, args, timeoutMs = 15000) {
  return new Promise((resolve) => {
    execFile(file, args, { timeout: timeoutMs, windowsHide: true, maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) => {
      resolve({ ok: !err, timedOut: !!err?.killed, code: err ? err.code : 0, stdout: String(stdout || ""), stderr: String(stderr || "") });
    });
  });
}

function sshRun(remoteCmd, timeoutMs = 15000) {
  if (!connectionReady || !settingsCurrent()) return Promise.resolve({ok:false,code:-1,stdout:'',stderr:'连接已变化，请重新打开 Cage'});
  return execAsync("ssh", [...SSH_BASE_ARGS, remoteCmd], timeoutMs);
}

const imageUploads = createImageUploads(spawn, () => SSH_BASE_ARGS);

function sshPipeReadFile(remotePath, timeoutMs = 15000, maxBytes = 15 * 1024 * 1024) {
  return new Promise((resolve) => {
    const cmd = `cat -- ${shellQuote(remotePath)}`;
    const child = spawn("ssh", ["-T", ...SSH_BASE_ARGS, cmd], { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    const chunks = [];
    let total = 0;
    let overflow = false;
    let stderr = "";
    let done = false;
    const finish = (ok, buffer = null, errMsg = "") => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve({ ok, buffer, error: errMsg });
    };
    const timer = setTimeout(() => {
      try { child.kill(); } catch {}
      finish(false, null, "读取图片超时");
    }, timeoutMs);
    child.stdout.on("data", (d) => {
      total += d.length;
      if (total > maxBytes) {
        overflow = true;
        try { child.kill(); } catch {}
        return;
      }
      chunks.push(d);
    });
    child.stderr.on("data", (d) => { stderr += d.toString("utf8"); });
    child.on("error", (err) => finish(false, null, String(err?.message || err)));
    child.on("close", (code) => {
      if (overflow) return finish(false, null, "图片体积超过限制");
      if (code !== 0) return finish(false, null, stderr.trim() || "文件不存在");
      finish(true, Buffer.concat(chunks));
    });
  });
}

async function checkLaunchGate() {
  const r = await sshRun("test -x /usr/local/bin/claude-preflight-gate.sh && /usr/local/bin/claude-preflight-gate.sh", 30000);
  return { ...r, ok: r.ok && /^\[PREFLIGHT-PASS\] /m.test(r.stdout) };
}

function shellQuote(s) {
  return "'" + String(s).replace(/'/g, "'\\''") + "'";
}

const accountManager = createAccountManager({
  sshRun: (cmd, timeoutMs) => sshRun(cmd, timeoutMs),
  spawnSsh: (remoteCmd) => spawn("ssh", ["-T", ...SSH_BASE_ARGS, remoteCmd], { windowsHide: true, stdio: ["pipe", "pipe", "pipe"] }),
  isVmRunning: () => isVmRunning(),
  snapshotDir: APP_DATA_DIR,
  onStateChanged: () => {
    invalidateStatus();
    try { doctorMcp?.invalidateQuotaCache?.(); } catch {}
  },
});

const accountChanges = createAccountChanges({
  readStatus: accountManager.getStatus,
  localBusy: () => accountManager.isBusy() || [...sessions.values()].some(s => s.agent === "claude" && s.alive),
  readSeat: async () => {
    const r = await sshRun("/usr/local/libexec/claude-cage-seat status", 6000);
    return r.ok === true ? JSON.parse(r.stdout) : null;
  },
});

const operations=createOperations({dir:APP_DATA_DIR,scope,events:()=>health.snapshot().events,
  enabled:()=>connectionReady && !shuttingDown && settingsCurrent() && getLicenseStatus().valid,
  status:accountChanges.status,sshRun,options:integrationOptions,manifest:()=>{
    const expected=path.basename(__dirname);
    verifyTree(__dirname,/^[a-f0-9]{64}$/.test(expected)?expected:undefined);
    return JSON.parse(fs.readFileSync(path.join(__dirname,'release-manifest.json'),'utf8'));
  }});
const doctorMcp = createDoctorAndMcp({
  sshRun: (cmd, timeoutMs) => sshRun(cmd, timeoutMs),
  spawnSsh: (remoteCmd) => spawn("ssh", ["-T", ...SSH_BASE_ARGS, remoteCmd], { windowsHide: true, stdio: ["pipe", "pipe", "pipe"] }),
  isVmRunning: () => isVmRunning(),
  getConnMode: () => CONN_MODE,
  collectStatus: (force) => collectStatus(force),
  accountManager,
  getMountDaemonStatus: (opts) => getMountDaemonStatus(opts),
  ensureLiveWinMount: (opts) => ensureLiveWinMount(opts),
  loadLiveMounts: () => loadLiveMounts(),
  readWinProxyCleanStatus: () => readWinProxyCleanStatus(),
  inspectLocalVmTraces: () => inspectLocalVmTraces(),
  cleanLocalVmTraces: () => cleanLocalVmTraces(),
  resetTunnels: () => { resetVncTunnel(); resetBrowserTunnel(); resetLocalExecTunnel(); },
  refreshAcpEndpoint: () => writeAcpEndpointDescriptor(),
  onQuotaUpdated: (q) => syncQuotaSnapshot(q),
});

const localExecBridge = createLocalExecBridge({
  appDataDir: APP_DATA_DIR,
  getConnMode: () => CONN_MODE,
  getSshBaseArgs: () => SSH_BASE_ARGS,
  sshRun: (cmd, timeoutMs) => sshRun(cmd, timeoutMs),
  spawnSsh: (remoteCmd) => spawn("ssh", ["-T", ...SSH_BASE_ARGS, remoteCmd], { windowsHide: true, stdio: ["pipe", "pipe", "pipe"] }),
  // The UI never owns a VPS tunnel, even after a runtime mode change.
  disableTunnel: true,
  getMounts: () => shuttingDown || mountChanging || !settingsCurrent() ? [] : loadLiveMounts(),
});

let serverStartedListening = false;
const localExecBackend = createLocalExecBackend({
  requiresDaemon: () => CONN_MODE === "vps" && process.env.CAGE_EXEC_DISABLE_TUNNEL !== "1",
  inProcess: localExecBridge,
  requestDaemon: mountClient.daemonLocalExecRequest,
});
const tryDaemonLocalExec = localExecBackend.request;

// A denial must be visible to both backends before the first asynchronous
// operation. Serialize updates to avoid an older grant overwriting a revocation.
let projectUpdate = Promise.resolve();
function queueProjectUpdate(work) {
  const result = projectUpdate.then(() => withProjectUpdate(APP_DATA_DIR,settingsCurrent,work));
  projectUpdate = result.catch(() => {});
  return result;
}

async function projectComputeImpact(project) {
  if (!projectExecError(getProjectExecPolicy(APP_DATA_DIR), project)) return undefined;
  const r = await tryDaemonLocalExec("/jobs", { method: "GET", timeoutMs: 5000 });
  const jobs = r === null ? localExecBridge.listJobs() : r.ok ? r.data.jobs : null;
  return { denied: true, jobs: Array.isArray(jobs) ? affectedComputeJobs(project, jobs) : null };
}

async function updateProjectAccess(list, project, grant, res, expected, approved) {
  let remoteAllowed;
  try {
    ({localAllowed:list,remoteAllowed} = await commitProjects({
      base:APP_DATA_DIR, current:()=>!shuttingDown && settingsCurrent() && getLicenseStatus().valid, list, expected, project, grant, approved,
      readDaemon:getMountDaemonStatus, syncRemote:syncRemoteCollabAllowlist,
    }));
  } catch (err) {
    return sendJson(res, { ok: false, error: String(err?.message || err),
      computeImpact: await projectComputeImpact(project) }, 500);
  }
  return sendJson(res, {
    ok: true, localAllowed: list, remoteAllowed,
    computeImpact: await projectComputeImpact(project),
    liveMounts: loadLiveMounts().map((m) => ({ ...m, remotePath: `/home/dev/win-mount/${m.name}` })),
  });
}

function resetLocalExecTunnel() {
  if (localExecBackend.isLocal()) {
    localExecBridge.resetTunnel();
  } else if (CONN_MODE === "vps" && serverStartedListening) {
    tryDaemonLocalExec("/reconnect", { method: "POST", body: {}, timeoutMs: 25000 }).catch(() => {});
  }
}

const workspaceFs = createWorkspaceFsActions({
  getMounts: () => loadLiveMounts(),
  sshRun: (cmd, timeoutMs) => sshRun(cmd, timeoutMs),
  spawnSsh: (remoteCmd) => spawn("ssh", ["-T", ...SSH_BASE_ARGS, remoteCmd], { windowsHide: true, stdio: ["pipe", "pipe", "pipe"] }),
  getConnMode: () => CONN_MODE,
});

// ---------- VMX & Shared Folders Helpers ----------
function readVmxDict() {
  const dict = {};
  if (fs.existsSync(VMX_PATH)) {
    for (const ln of fs.readFileSync(VMX_PATH, "utf8").split(/\r?\n/)) {
      const m = ln.match(/^\s*([^#=\s]+)\s*=\s*"(.*)"\s*$/);
      if (m) dict[m[1]] = m[2];
    }
  }
  return dict;
}

function saveVmxValues(updates, removePatterns = []) {
  const lines = fs.existsSync(VMX_PATH)
    ? fs.readFileSync(VMX_PATH, "utf8").split(/\r?\n/).filter((l, i, arr) => !(i === arr.length - 1 && l === ""))
    : [];
  const filtered = lines.filter((l) => !removePatterns.some((re) => re.test(l)));
  for (const [k, v] of Object.entries(updates)) {
    const idx = filtered.findIndex((l) => new RegExp(`^\\s*${k.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*=`).test(l));
    const entry = `${k} = "${v}"`;
    if (idx >= 0) filtered[idx] = entry;
    else filtered.push(entry);
  }
  fs.writeFileSync(VMX_PATH, filtered.join("\n") + "\n", "utf8");
}

function readSharedFoldersFromVmx() {
  const vmx = readVmxDict();
  const max = parseInt(vmx["sharedFolder.maxNum"] || "0", 10) || 0;
  const list = [];
  for (let i = 0; i < max; i++) {
    const p = `sharedFolder${i}.`;
    if (vmx[`${p}present`] === "TRUE" && vmx[`${p}guestName`] && vmx[`${p}hostPath`]) {
      list.push({
        name: vmx[`${p}guestName`],
        hostPath: vmx[`${p}hostPath`],
        readOnly: vmx[`${p}writeAccess`] === "FALSE",
        guestPath: `/mnt/hgfs/${vmx[`${p}guestName`]}`
      });
    }
  }
  return list;
}

function writeSharedFoldersToVmx(folders) {
  const updates = {
    "isolation.tools.hgfs.disable": "FALSE",
    "sharedFolder.maxNum": String(folders.length)
  };
  folders.forEach((f, i) => {
    const p = `sharedFolder${i}.`;
    updates[`${p}present`] = "TRUE";
    updates[`${p}enabled`] = "TRUE";
    updates[`${p}readAccess`] = "TRUE";
    updates[`${p}writeAccess`] = f.readOnly ? "FALSE" : "TRUE";
    updates[`${p}hostPath`] = f.hostPath;
    updates[`${p}guestName`] = f.name;
    updates[`${p}expiration`] = "never";
  });
  saveVmxValues(updates, [/^\s*sharedFolder\d+\./, /^\s*sharedFolder\.maxNum\s*=/]);
}

async function isVmRunning() {
  if (!connectionReady) return false;
  if (CONN_MODE === "vps") return true;
  const r = await execAsync(VMRUN_EXE, ["list"], 8000);
  return r.ok && r.stdout.toLowerCase().includes(VMX_PATH.toLowerCase());
}

async function listSnapshots() {
  if (CONN_MODE === "vps") return [];
  const r = await execAsync(VMRUN_EXE, ["-T", "ws", "listSnapshots", VMX_PATH], 8000);
  if (!r.ok) return [];
  return r.stdout.split(/\r?\n/).slice(1).map((s) => s.trim()).filter(Boolean);
}

async function getWindowsDrives() {
  const ps = `[System.IO.DriveInfo]::GetDrives() | Where-Object { $_.IsReady -and ($_.DriveType -eq 'Fixed' -or $_.DriveType -eq 'Removable') } | ForEach-Object { @{ root=$_.Name; letter=$_.Name.Substring(0,1); label=$_.VolumeLabel; totalGB=[math]::Round($_.TotalSize/1GB,0); freeGB=[math]::Round($_.AvailableFreeSpace/1GB,0) } } | ConvertTo-Json -Compress`;
  const r = await execAsync("powershell.exe", ["-NoProfile", "-Command", ps], 8000);
  if (!r.ok || !r.stdout.trim()) return [];
  try {
    const parsed = JSON.parse(r.stdout.trim());
    return Array.isArray(parsed) ? parsed : [parsed];
  } catch { return []; }
}

// ---------- Node.env Read/Write ----------
function readNodeEnv() {
  const cfg = {
    PROXY_TYPE: "socks",
    PROXY_SERVER_IP: "",
    PROXY_SERVER_PORT: "",
    PROXY_TRANSPORT: "tcp",
    PROXY_USER: "",
    PROXY_PASS: "",
    LANDING_ENABLE: "false",
    LANDING_TYPE: "socks",
    LANDING_IP: "",
    LANDING_PORT: "",
    LANDING_USER: "",
    LANDING_PASS: "",
    TIMEZONE: "Asia/Taipei"
  };
  if (fs.existsSync(NODE_ENV_PATH)) {
    for (const ln of fs.readFileSync(NODE_ENV_PATH, "utf8").split(/\r?\n/)) {
      const m = ln.match(/^\s*([A-Z0-9_]+)\s*=\s*"([^"]*)"\s*$/);
      if (m) cfg[m[1]] = m[2];
    }
  }
  return cfg;
}

function saveNodeEnv(cfg) {
  const prev = readNodeEnv();
  const text = [
    "# 由 Claude Cage VM UI 生成",
    `PROXY_TYPE="${cfg.PROXY_TYPE || "custom"}"`,
    `PROXY_SERVER_IP="${cfg.PROXY_SERVER_IP || ""}"`,
    `PROXY_SERVER_PORT="${cfg.PROXY_SERVER_PORT || ""}"`,
    `PROXY_TRANSPORT="${cfg.PROXY_TRANSPORT || "tcp"}"`,
    `PROXY_USER="${cfg.PROXY_USER !== undefined ? cfg.PROXY_USER : (prev.PROXY_USER || "")}"`,
    `PROXY_PASS="${cfg.PROXY_PASS !== undefined ? cfg.PROXY_PASS : (prev.PROXY_PASS || "")}"`,
    "",
    "# 第二跳：个人独享静态落地（可选）",
    `LANDING_ENABLE="${cfg.LANDING_ENABLE === true || cfg.LANDING_ENABLE === "true" ? "true" : "false"}"`,
    `LANDING_TYPE="${cfg.LANDING_TYPE || "socks"}"`,
    `LANDING_IP="${cfg.LANDING_IP || ""}"`,
    `LANDING_PORT="${cfg.LANDING_PORT || ""}"`,
    `LANDING_USER="${cfg.LANDING_USER !== undefined ? cfg.LANDING_USER : (prev.LANDING_USER || "")}"`,
    `LANDING_PASS="${cfg.LANDING_PASS !== undefined ? cfg.LANDING_PASS : (prev.LANDING_PASS || "")}"`,
    "",
    `TIMEZONE="${cfg.TIMEZONE || "Asia/Taipei"}"`,
    `PHYS_IF=""`,
    `HOST_LAN_CIDR=""`
  ].join("\n") + "\n";
  fs.writeFileSync(NODE_ENV_PATH, text, "utf8");
}

// ---------- Pinned Projects Store ----------
let projects = [
  { id: "p_home", name: "虚拟机主目录 (~)", path: "/home/dev", pinned: true }
];
try {
  if (fs.existsSync(PROJECTS_FILE)) {
    const loaded = JSON.parse(fs.readFileSync(PROJECTS_FILE, "utf8"));
    if (Array.isArray(loaded) && loaded.length > 0) projects = loaded;
  }
} catch {}
function saveProjects() {
  try { fs.writeFileSync(PROJECTS_FILE, JSON.stringify(projects, null, 2), "utf8"); } catch {}
}

// ---------- Auto-heal HGFS ----------
async function ensureHgfsMounted(force = false) {
  if (CONN_MODE === "vps") return { ok: false };
  if (!force) {
    const c = await sshRun("mountpoint -q /mnt/hgfs && [ -n \"$(ls -A /mnt/hgfs 2>/dev/null)\" ] && echo OK || echo NEED", 8000);
    if (c.ok && c.stdout.trim() === "OK") return { ok: true };
  }
  await execAsync(VMRUN_EXE, ["-T", "ws", "enableSharedFolders", VMX_PATH], 10000);
  await sshRun("sudo systemctl restart mnt-hgfs.service 2>/dev/null || true", 10000);
  return { ok: true };
}

// ---------- Live Status Collector ----------
let cachedStatus = null;
let statusTs = 0;

let statusPending;
let epoch = 0;
function invalidateStatus() { epoch++; cachedStatus = null; statusPending = null; }
async function collectStatus(force = false) {
  if (statusPending) return statusPending;
  const now = Date.now();
  if (!force && cachedStatus && now - statusTs < 15000) return cachedStatus;
  const generation = epoch;
  const pending = probeStatus(generation).then(st => {
    if (epoch !== generation) return collectStatus();
    health.record(st, Date.now()-now); operations.observed(st);
    return st;
  }, err => { if (epoch === generation) {health.record(null, Date.now()-now);operations.observed(null);} throw err; });
  statusPending = pending;
  try { return await pending; } finally { if (statusPending === pending) statusPending = null; }
}
async function probeStatus(generation) {
  const now = Date.now();

  const isVps = CONN_MODE === "vps";
  let hardware = null;
  let snapshots = [];
  let sharedFolders = [];
  let nodeCfg = null;

  if (!isVps) {
    const vmx = readVmxDict();
    hardware = {
      displayName: vmx["displayName"] || "Claude-Debian13",
      cpus: parseInt(vmx["numvcpus"] || "4", 10),
      memMB: parseInt(vmx["memsize"] || "8192", 10),
      mac: vmx["ethernet0.address"] || ""
    };
    snapshots = await listSnapshots();
    sharedFolders = readSharedFoldersFromVmx();
    nodeCfg = readNodeEnv();
  }

  const running = await isVmRunning();

  if (epoch !== generation) return null;
  if (!running) {
    cachedStatus = {
      vmRunning: false, sshReady: false, hardware, snapshots,
      configuredLandingIp: nodeCfg && nodeCfg.LANDING_ENABLE === "true" ? nodeCfg.LANDING_IP : "",
      configuredTimezone: nodeCfg ? nodeCfg.TIMEZONE : "Asia/Taipei",
      sharedFolders,
      checkedAt: new Date().toISOString()
    };
    statusTs = now;
    return cachedStatus;
  }

  // Only a marker from the remote shell proves SSH worked. A later probe may fail or time out.
  const sshMarker = "CAGE_SSH_READY";
  const probe = `
    printf '%s\\n' ${sshMarker}
    SB=$(systemctl is-active sing-box 2>/dev/null || echo inactive)
    TUN=$(ip link show tun0 >/dev/null 2>&1 && echo up || echo down)
    KS=$( (sudo -n nft list table inet claude_vps_shield >/dev/null 2>&1 || sudo -n nft list table inet claude_killswitch >/dev/null 2>&1) && echo active || echo missing)
    V6=$(cat /proc/sys/net/ipv6/conf/all/disable_ipv6 2>/dev/null || echo 0)
    DNS=$(grep -qE '^nameserver[[:space:]]+1\\.1\\.1\\.1$' /etc/resolv.conf && echo locked || echo unlocked)
    TZ=$(timedatectl show -p Timezone --value 2>/dev/null || echo unknown)
    CD_RUN=$(pgrep -u dev -x claude-desktop >/dev/null 2>&1 && echo true || echo false)
    CLAUDE_V=$(/home/dev/.local/bin/claude --version 2>/dev/null | head -n 1 || echo "")
    CODEX_V=$(/home/dev/.local/bin/codex --version 2>/dev/null | head -n 1 || echo "")
    HOST_NAME=$(hostname 2>/dev/null || echo "")
    CPU_CORES=$(nproc 2>/dev/null || echo 0)
    MEM_TOTAL_MB=$(free -m 2>/dev/null | awk '/^Mem:/{print $2}' || echo 0)
    DISK_USE=$(df -h / | awk 'NR==2{print $3 "/" $2 " (" $5 ")"}')
    MEM_USE=$(free -h | awk '/^Mem:/{print $3 "/" $2}')
    (${ACTIVE_ENV_SOURCE_CMD} || true) >/dev/null 2>&1
    AUTH_JSON=$( (${ACTIVE_ENV_SOURCE_CMD} || true); /home/dev/.local/bin/claude auth status </dev/null 2>/dev/null || true )
    ACTIVE_ACC_ID=$( (${ACTIVE_ENV_SOURCE_CMD} || true); printf '%s' "\${CLAUDE_CAGE_ACCOUNT_ID:-default}" )
    if [ -z "$AUTH_JSON" ] || ! echo "$AUTH_JSON" | jq -e 'type == "object"' >/dev/null 2>&1; then AUTH_JSON='{}'; fi
    T0=$(date +%s%3N)
    IPJSON=$(curl -4 -fsS --max-time 4 https://ipinfo.io/json 2>/dev/null || true)
    if [ -z "$IPJSON" ] || ! echo "$IPJSON" | jq -e '.ip' >/dev/null 2>&1; then
      IPJSON=$(curl -4 -fsS --max-time 4 https://ipwho.is/ 2>/dev/null | jq '{ip:.ip, country:.country_code, city:.city, org:("AS" + ((.connection.asn // "")|tostring) + " " + (.connection.org // .connection.isp // "")), timezone:(.timezone.id // "")}' 2>/dev/null || true)
    fi
    if [ -z "$IPJSON" ] || ! echo "$IPJSON" | jq -e '.ip' >/dev/null 2>&1; then IPJSON='{}'; fi
    T1=$(date +%s%3N)
    LAT=$(( T1 - T0 ))
    EXIT_IP=$(echo "$IPJSON" | jq -r '.ip // ""')
    FRAUD=""
    MOUNTS_JSON=${isVps ? "'[]'" : `$(python3 -c 'import os,json; print(json.dumps(sorted([d for d in os.listdir("/mnt/hgfs") if os.path.isdir(os.path.join("/mnt/hgfs", d))]) if os.path.isdir("/mnt/hgfs") else []))' 2>/dev/null || echo '[]')`}
    SEAT_JSON=${isVps ? `$(test -x /usr/local/libexec/claude-cage-seat && /usr/local/libexec/claude-cage-seat status 2>/dev/null || true)` : "'{}'"}
    if [ -z "$SEAT_JSON" ] || ! echo "$SEAT_JSON" | jq -e 'type == "object"' >/dev/null 2>&1; then SEAT_JSON='{}'; fi
    jq -n \
      --arg sb "$SB" --arg tun "$TUN" --arg ks "$KS" --arg v6 "$V6" --arg dns "$DNS" --arg tz "$TZ" \
      --arg cdrun "$CD_RUN" --arg claude "$CLAUDE_V" --arg codex "$CODEX_V" --arg fraud "$FRAUD" \
      --arg hname "$HOST_NAME" --argjson cores "$CPU_CORES" --argjson memmb "$MEM_TOTAL_MB" \
      --arg disk "$DISK_USE" --arg mem "$MEM_USE" --argjson lat "$LAT" \
      --arg accid "$ACTIVE_ACC_ID" \
      --argjson ipinfo "$IPJSON" --argjson auth "$AUTH_JSON" --argjson mounts "$MOUNTS_JSON" --argjson seat "$SEAT_JSON" \
      '{
        singBox:$sb, tun:$tun, killSwitch:$ks, ipv6Disabled:($v6=="1"), dns:$dns, timezone:$tz,
        claudeDesktopRunning:($cdrun=="true"), latencyMs:$lat, diskUse:$disk, memUse:$mem,
        hostname:$hname, cpuCores:$cores, memTotalMB:$memmb,
        claudeVersion:$claude, codexVersion:$codex, fraudScore:$fraud, mounts:$mounts,
        seat:$seat,
        claudeLoggedIn:(if ($auth.loggedIn|type)=="boolean" then $auth.loggedIn else null end), claudeSub:($auth.subscriptionType // ""),
        claudeEmail:($auth.email // ""), claudeAuthMethod:($auth.authMethod // "none"),
        claudeAccountId:$accid,
        exitIp:($ipinfo.ip // ""), country:($ipinfo.country // ""), city:($ipinfo.city // ""),
        org:($ipinfo.org // ""), ipTimezone:($ipinfo.timezone // "")
      }'
  `;

  const res = await sshRun(probe, 22000);
  if (epoch !== generation) return null;
  const lines = res.stdout.trim().split(/\r?\n/);
  const markerIndex = lines.indexOf(sshMarker);
  const sshReady = markerIndex >= 0;
  if (!res.ok || !sshReady) {
    cachedStatus = {
      vmRunning: true, sshReady, safe: false, hardware, snapshots, sharedFolders,
      healthIssue: sshReady ? "probe-incomplete" : "ssh-unavailable",
      timedOut: res.timedOut || /timed out/i.test(res.stderr),
      sshFailure: /host key verification failed/i.test(res.stderr) ? 'host-key' : /permission denied/i.test(res.stderr) ? 'auth' : null,
      checkedAt: new Date().toISOString()
    };
    statusTs = Date.now();
    return cachedStatus;
  }

  try {
    const data = JSON.parse(lines.slice(markerIndex + 1).join("\n"));
    if (!isVps && (!data.mounts || data.mounts.length === 0)) {
      await ensureHgfsMounted(false);
      if (epoch !== generation) return null;
    }
    const resolvedHw = isVps
      ? { displayName: data.hostname || VM_IP, cpus: Number(data.cpuCores || 0), memMB: Number(data.memTotalMB || 0), mac: "" }
      : hardware;
    const safe =
      data.singBox === "active" &&
      data.tun === "up" &&
      data.killSwitch === "active" &&
      data.ipv6Disabled &&
      data.dns === "locked" &&
      Boolean(data.exitIp) &&
      !["CN", "HK", "MO", "RU", ""].includes(data.country) &&
      (!isVps || (data.country === "TW" && /^AS3462\b/i.test(data.org || "") && data.timezone === "Asia/Taipei"));

    // Optional enrichment is cached by destination, never part of the launch gate.
    if (safe && net.isIPv4(data.exitIp)) data.fraudScore = readScore(SSH_BASE_ARGS, data.exitIp, () =>
      sshRun(`curl -4 -fsS --max-time 8 'https://scamalytics.com/ip/${data.exitIp}' 2>/dev/null | grep -oE 'Fraud Score:[[:space:]]*[0-9]+' | head -n 1 | grep -oE '[0-9]+'`, 12000));
    const seat = isVps ? enrichSeatStatus(data.seat) : null;
    cachedStatus = {
      vmRunning: true, sshReady: true, safe, hardware: resolvedHw, snapshots,
      sharedFolders,
      chainedStatic: isVps ? false : Boolean(nodeCfg && nodeCfg.LANDING_ENABLE === "true"),
      ...data,
      seat,
      healthIssue: data.exitIp ? null : "egress-unverified",
      checkedAt: new Date().toISOString()
    };
    if (settingsCurrent()) writeAccountStatusSnapshot(APP_DATA_DIR, {
      ...data,
      seat: data.seat,
      checkedAt: Date.now(),
    });
    if (isVps && seat && settingsCurrent()) {
      syncCollabStateSnapshot({
        cageUiRunning: true,
        cageUiUrl: `http://127.0.0.1:${PORT}`,
        seat:data.seat,
      });
    }
  } catch {
    cachedStatus = { vmRunning: true, sshReady: true, safe: false, healthIssue: "probe-incomplete", hardware, snapshots, sharedFolders, checkedAt: new Date().toISOString() };
  }
  statusTs = Date.now();
  return cachedStatus;
}

// ---------- Native Interactive PTY Sessions ----------
const sessions = new Map();
let bridgeEnsured = false;

async function ensurePtyBridgeInVm() {
  if (bridgeEnsured) return;
  const chk = await sshRun("test -x /usr/local/bin/vm-pty-bridge.py && grep -q 'pending_writes' /usr/local/bin/vm-pty-bridge.py && echo OK || echo MISS", 6000);
  if (chk.ok && chk.stdout.trim() === "OK") { bridgeEnsured = true; return; }
  const b64 = Buffer.from(PTY_BRIDGE_PY, "utf8").toString("base64");
  await sshRun(`echo ${shellQuote(b64)} | base64 -d | sudo tee /usr/local/bin/vm-pty-bridge.py >/dev/null && sudo chmod 755 /usr/local/bin/vm-pty-bridge.py`, 10000);
  bridgeEnsured = true;
}

async function trustClaudeWorkspaceDir(cwd) {
  const clean = String(cwd || "").trim().replace(/\/+$/, "");
  if (!clean || (clean !== "/home/dev" && !clean.startsWith("/home/dev/") && !clean.startsWith("/mnt/hgfs/")) || clean.includes("..")) {
    return { ok: false, error: "仅允许信任 /home/dev 或挂载工作区下的目录" };
  }
  const py = `
import os, json, sys, tempfile
cwd = sys.argv[1]
cfg_dir = os.environ.get("CLAUDE_CONFIG_DIR") or "/home/dev/.claude"
targets = ["/home/dev/.claude.json"]
alt = os.path.join(cfg_dir, ".claude.json")
if os.path.abspath(cfg_dir) != os.path.abspath("/home/dev/.claude"):
    targets.append(alt)
updated = []
for p in targets:
    try:
        parent = os.path.dirname(p)
        if not os.path.isdir(parent):
            continue
        data = {}
        if os.path.isfile(p):
            with open(p, "r", encoding="utf-8", errors="replace") as f:
                data = json.load(f)
        if not isinstance(data, dict):
            data = {}
        projs = data.setdefault("projects", {})
        if not isinstance(projs, dict):
            projs = {}
            data["projects"] = projs
        ent = projs.get(cwd)
        if not isinstance(ent, dict):
            ent = {}
        if ent.get("hasTrustDialogAccepted") is True:
            updated.append(p)
            continue
        ent["hasTrustDialogAccepted"] = True
        projs[cwd] = ent
        fd, tmp = tempfile.mkstemp(prefix=".claude.json.", dir=parent)
        try:
            with os.fdopen(fd, "w", encoding="utf-8") as wf:
                json.dump(data, wf, indent=2, ensure_ascii=False)
                wf.write("\\n")
            os.chmod(tmp, 0o600)
            os.replace(tmp, p)
        finally:
            if os.path.exists(tmp):
                try: os.remove(tmp)
                except Exception: pass
        updated.append(p)
    except Exception as e:
        print(json.dumps({"ok": False, "error": str(e)}))
        sys.exit(1)
print(json.dumps({"ok": True, "cwd": cwd, "updated": updated}))
`;
  const r = await sshRun(`${ACTIVE_ENV_SOURCE_CMD} || true; python3 -c ${shellQuote(py)} ${shellQuote(clean)}`, 8000);
  if (!r.ok) return { ok: false, error: (r.stderr || r.stdout || "写入目录信任状态失败").trim() };
  return parseLastJsonLine(r.stdout, { ok: true, cwd: clean });
}

function buildClaudeCmd({ model = "", effort = "", contextLimit = "200k", permissionMode = "acceptEdits", resumeId = "", sessionId = "", continueLast = false }) {
  const args = ["/home/dev/.local/bin/claude"];
  const rawLimit = String(contextLimit || "200k").trim().toLowerCase();
  let limitTokens = 200000;
  const lm = rawLimit.match(/^(\d+(?:\.\d+)?)\s*(k|m)?$/);
  if (lm) {
    const n = parseFloat(lm[1]);
    limitTokens = lm[2] === "m" ? Math.round(n * 1e6) : lm[2] === "k" ? Math.round(n * 1e3) : Math.round(n);
  }
  let effModel = String(model || "").trim();
  if (limitTokens > 200000) {
    if (!effModel) effModel = "sonnet[1m]";
    else if (effModel !== "haiku" && !effModel.endsWith("[1m]")) effModel = `${effModel}[1m]`;
  }
  if (effModel) args.push("--model", effModel);
  if (effort && ["low", "medium", "high", "xhigh", "max"].includes(effort)) args.push("--effort", effort);
  if (rawLimit !== "200k" && rawLimit !== "1m" && rawLimit !== "auto" && limitTokens >= 100000) {
    args.push("--autocompact", `${Math.round(limitTokens / 1000)}k`);
  }
  if (permissionMode && ["acceptEdits", "auto", "bypassPermissions", "plan"].includes(permissionMode)) {
    args.push("--permission-mode", permissionMode);
  }
  if (resumeId) { args.push("--resume", resumeId); return args; }
  if (continueLast) {
    const baseStr = args.map(shellQuote).join(" ");
    return ["/bin/bash", "-lc", `${baseStr} --continue || ${baseStr}`];
  }
  if (sessionId) { args.push("--session-id", sessionId); }
  return args;
}

async function createSession(opts) {
  await ensurePtyBridgeInVm();
  const safeCwd = opts.cwd && opts.cwd.startsWith("/") ? opts.cwd : "/home/dev";
  let cmdArgs;
  let title;
  let claudeSessionId = "";
  if (opts.agent === "claude") {
    if (opts.resumeId) {
      claudeSessionId = String(opts.resumeId).trim();
    } else if (!opts.continueLast) {
      claudeSessionId = crypto.randomUUID();
    }
    cmdArgs = buildClaudeCmd({ ...opts, sessionId: claudeSessionId });
    const savedAlias = claudeSessionId && cliMemory.meta[claudeSessionId]?.alias;
    title = savedAlias || opts.title || (opts.resumeId ? "Claude (恢复)" : "Claude Code");
    if (claudeSessionId) {
      cliMemory.lastSessionId = claudeSessionId;
      cliMemory.meta[claudeSessionId] = {
        ...(cliMemory.meta[claudeSessionId] || {}),
        cwd: safeCwd,
        updatedAt: Date.now()
      };
      saveCliMemory();
    }
  } else if (opts.agent === "codex") {
    cmdArgs = ["/home/dev/.local/bin/codex"];
    if (opts.model) cmdArgs.push("-m", opts.model);
    title = opts.title || "Codex CLI";
  } else {
    cmdArgs = ["/bin/bash", "-l"];
    title = opts.title || "终端 Shell";
  }

  const bridgeCmd = [
    "python3", "/usr/local/bin/vm-pty-bridge.py",
    "--cwd", shellQuote(safeCwd),
    "--cols", String(opts.cols || 120), "--rows", String(opts.rows || 34),
    ...(opts.agent === "claude" ? ["--claude-seat"] : []),
    "--", ...cmdArgs.map(shellQuote)
  ].join(" ");
  const remoteCmd = opts.agent === "claude"
    ? `${ACTIVE_ENV_SOURCE_CMD} || true; ${bridgeCmd}`
    : bridgeCmd;

  const child = spawn("ssh", ["-T", ...SSH_BASE_ARGS, remoteCmd], { windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
  const session = {
    id: opts.id, agent: opts.agent, title, cwd: safeCwd, claudeSessionId,
    createdAt: Date.now(), alive: true, exitCode: null, child,
    clients: new Set(), scrollback: [], scrollbackBytes: 0, stdoutBuf: ""
  };

  const broadcast = (payload) => {
    const txt = JSON.stringify(payload);
    for (const ws of session.clients) if (ws.readyState === 1) ws.send(txt);
  };
  const appendScrollback = (chunkStr) => {
    session.scrollback.push(chunkStr);
    session.scrollbackBytes += chunkStr.length;
    while (session.scrollbackBytes > 300_000 && session.scrollback.length > 1) {
      session.scrollbackBytes -= session.scrollback.shift().length;
    }
  };

  child.stdout.on("data", (buf) => {
    session.stdoutBuf += buf.toString("utf8");
    let nl;
    while ((nl = session.stdoutBuf.indexOf("\n")) !== -1) {
      const line = session.stdoutBuf.slice(0, nl).trim();
      session.stdoutBuf = session.stdoutBuf.slice(nl + 1);
      if (!line) continue;
      try {
        const msg = JSON.parse(line);
        if (msg.t === "o" && msg.d) {
          const dec = Buffer.from(msg.d, "base64").toString("utf8");
          appendScrollback(dec);
          broadcast({ type: "output", data: dec });
        } else if (msg.t === "x") {
          session.alive = false;
          session.exitCode = msg.code ?? 0;
          broadcast({ type: "exit", code: session.exitCode });
        }
      } catch {
        appendScrollback(line + "\r\n");
        broadcast({ type: "output", data: line + "\r\n" });
      }
    }
  });
  child.stderr.on("data", (buf) => {
    const t = buf.toString("utf8");
    if (t.trim()) {
      const fmt = `\x1b[33m${t.replace(/\n/g, "\r\n")}\x1b[0m`;
      appendScrollback(fmt);
      broadcast({ type: "output", data: fmt });
    }
  });
  child.on("close", (code) => {
    session.alive = false;
    session.exitCode = code ?? 0;
    broadcast({ type: "exit", code: session.exitCode });
  });

  sessions.set(opts.id, session);
  return session;
}

function killSession(id) {
  const s = sessions.get(id);
  if (!s) return;
  try { s.child.kill(); } catch {}
  for (const ws of s.clients) { try { ws.close(); } catch {} }
  sessions.delete(id);
}

// ---------- HTTP Server ----------
const MIME = { ".html": "text/html; charset=utf-8", ".js": "application/javascript; charset=utf-8", ".mjs": "application/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".svg": "image/svg+xml", ".png": "image/png", ".json": "application/json; charset=utf-8" };
function sendJson(res, obj, code = 200) {
  res.writeHead(code, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
  res.end(JSON.stringify(obj));
}
function readBody(req, maxChars = 2_000_000) {
  return new Promise((resolve) => {
    let d = "";
    req.setEncoding('utf8'); // A multibyte character may straddle two HTTP chunks.
    req.on("data", (c) => { d += c; if (d.length > maxChars) req.destroy(); });
    req.on("end", () => { try { resolve(JSON.parse(d || "{}")); } catch { resolve({}); } });
  });
}
function readRawBody(req, maxBytes = 12 * 1024 * 1024) {
  return new Promise((resolve) => {
    const chunks = [];
    let total = 0;
    let tooLarge = false;
    req.on("data", (c) => {
      total += c.length;
      if (total > maxBytes) {
        tooLarge = true;
        req.resume();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => {
      if (tooLarge) return resolve({ ok: false, error: `文件过大，单个上限 ${Math.round(maxBytes / (1024 * 1024))} MB` });
      resolve({ ok: true, buffer: Buffer.concat(chunks) });
    });
    req.on("error", (err) => resolve({ ok: false, error: String(err?.message || err) }));
  });
}

// ---------- Graceful Auto-Shutdown Watchdog (SSE lifecycle + 4s grace period so F5 reload never shuts down VM) ----------
const activeUiClients = new Set();
let exitShutdownTimer = null;
let shuttingDown = false;
let activityGeneration = 0;
let activeHandlers = 0;
const openResponses = new Set();

function getExitPolicy() {
  const p = appCfg.exitPolicy;
  if (p === "shutdown" || p === "suspend" || p === "keep") return p;
  return appCfg.autoShutdownOnExit === false ? "keep" : "shutdown";
}

function cancelPendingExitShutdown() {
  ++activityGeneration;
  if (exitShutdownTimer) {
    clearTimeout(exitShutdownTimer);
    exitShutdownTimer = null;
  }
}

// ---------- On-Demand Local Isolated VM Gate (Strict Single-VM Isolation & Trace Cleanup) ----------
const LOCAL_VM_IP = appCfg.localVmIp || (CONN_MODE === 'vmware' ? VM_IP : '');
const LOCAL_VM_USER = appCfg.localVmUser || 'dev';
const LOCAL_VM_KEY = appCfg.localVmKey || (CONN_MODE === 'vmware' ? SSH_KEY : '');
let localVmStartedBySession = false;
let localVmJob = {
  busy: false,
  action: "",
  startedAt: null,
  finishedAt: null,
  ok: null,
  error: "",
  verify: null,
  cleanup: null,
  steps: []
};

function pushLocalVmStep(step, status = "running", detail = "") {
  const existing = localVmJob.steps.find((s) => s.step === step);
  if (existing) {
    existing.status = status;
    if (detail) existing.detail = detail;
    existing.ts = new Date().toISOString();
  } else {
    localVmJob.steps.push({ step, status, detail, ts: new Date().toISOString() });
  }
}

async function queryLocalVmRunning() {
  if (!VMX_PATH || !VMRUN_EXE) return { ok: false, running: false, error: "vmrun or vmx path missing" };
  const r = await execAsync(VMRUN_EXE, ["list"], 8000);
  if (!r.ok) return { ok: false, running: false, error: (r.stderr || r.stdout || "vmrun list failed").trim() };
  const target = path.resolve(VMX_PATH).toLowerCase();
  const lines = r.stdout.split(/\r?\n/).slice(1).map((line) => line.trim()).filter(Boolean);
  const running = lines.some((line) => path.resolve(line).toLowerCase() === target);
  return { ok: true, running, error: "" };
}

async function isLocalVmRunning() {
  const q = await queryLocalVmRunning();
  return q.ok && q.running;
}

function localVmSshRun(remoteCmd, timeoutMs = 20000, stdinText = null) {
  return new Promise((resolve) => {
    if (!LOCAL_VM_IP || !LOCAL_VM_KEY || !fs.existsSync(LOCAL_VM_KEY)) return resolve({ok:false,stdout:'',stderr:'请先配置本地 VM 连接'});
    const keyArgs = ['-i', LOCAL_VM_KEY];
    const args = [
      ...keyArgs,
      "-p", "22",
      "-o", "BatchMode=yes",
      "-o", "ConnectTimeout=5",
      '-o', 'StrictHostKeyChecking=yes', '-o', 'UpdateHostKeys=no',
      '-o', 'IdentitiesOnly=yes', '-o', 'ForwardAgent=no',
      "-o", "LogLevel=ERROR",
      `${LOCAL_VM_USER}@${LOCAL_VM_IP}`,
      remoteCmd
    ];
    const child = spawn("ssh", args, {
      windowsHide: true,
      stdio: [stdinText != null ? "pipe" : "ignore", "pipe", "pipe"]
    });
    let stdout = "";
    let stderr = "";
    let done = false;
    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      try { child.kill(); } catch {}
      resolve({ ok: false, code: -1, stdout, stderr: stderr || "SSH timeout" });
    }, timeoutMs);
    child.stdout.on("data", (d) => { stdout += d.toString(); });
    child.stderr.on("data", (d) => { stderr += d.toString(); });
    child.on("error", (err) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve({ ok: false, code: -1, stdout, stderr: String(err.message) });
    });
    child.on("close", (code) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve({ ok: code === 0, code: code ?? -1, stdout, stderr });
    });
    if (stdinText != null && child.stdin) {
      child.stdin.on("error", () => {});
      try {
        child.stdin.write(stdinText, "utf8");
        child.stdin.end();
      } catch {}
    }
  });
}

function getLocalVmKnownHostsFiles() {
  const sshDir = path.join(os.homedir(), ".ssh");
  return [path.join(sshDir, "known_hosts"), path.join(sshDir, "known_hosts.old")];
}

function isLocalVmKnownHostLine(line) {
  const t = line.trim();
  if (!t || t.startsWith("#")) return false;
  const hostToken = t.split(/\s+/)[0] || "";
  const hosts = hostToken.split(",");
  // Never remove multi-host entries or the remote connection's trust record.
  return !!LOCAL_VM_IP && hosts.length === 1 && hosts[0] === LOCAL_VM_IP && (CONN_MODE !== 'vps' || LOCAL_VM_IP !== VM_IP);
}

function inspectLocalVmTraces() {
  let knownHostsEntries = 0;
  for (const f of getLocalVmKnownHostsFiles()) {
    try {
      if (!fs.existsSync(f)) continue;
      const lines = fs.readFileSync(f, "utf8").split(/\r?\n/);
      knownHostsEntries += lines.filter(isLocalVmKnownHostLine).length;
    } catch {}
  }
  let vmLogFiles = 0;
  try {
    const vmDir = VMX_PATH ? path.dirname(VMX_PATH) : "";
    if (vmDir && fs.existsSync(vmDir)) {
      vmLogFiles = fs.readdirSync(vmDir).filter((n) => /^vmware(-\d+)?\.log$/i.test(n)).length;
    }
  } catch {}
  let tempFiles = 0;
  try {
    const tmpDir = os.tmpdir();
    tempFiles = fs.readdirSync(tmpDir).filter((n) => n.startsWith("claude-local-vm-")).length;
  } catch {}
  return { knownHostsEntries, vmLogFiles, tempFiles };
}

async function readWinProxyCleanStatus() {
  const envDirty = ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy"]
    .filter((k) => Boolean(process.env[k]));
  const r = await execAsync(
    "reg",
    ["query", "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings", "/v", "ProxyEnable"],
    4000
  );
  const enabled = r.ok && /0x1\b/i.test(r.stdout);
  return {
    winProxyClean: !enabled && envDirty.length === 0,
    proxyEnable: enabled ? 1 : 0,
    envDirty
  };
}

async function cleanLocalVmTraces() {
  const running = await isLocalVmRunning();
  let knownHostsRemoved = 0;
  for (const f of getLocalVmKnownHostsFiles()) {
    try {
      if (!fs.existsSync(f)) continue;
      const raw = fs.readFileSync(f, "utf8");
      const lines = raw.split(/\r?\n/);
      const kept = [];
      for (const line of lines) {
        if (isLocalVmKnownHostLine(line)) {
          knownHostsRemoved++;
        } else {
          kept.push(line);
        }
      }
      if (kept.length !== lines.length) {
        const nextContent = kept.join("\n").replace(/\n+$/, "") + (kept.some((l) => l.trim()) ? "\n" : "");
        fs.writeFileSync(f, nextContent, "utf8");
      }
    } catch {}
  }

  let vmLogsRemoved = 0;
  if (!running && VMX_PATH) {
    try {
      const vmDir = path.dirname(VMX_PATH);
      if (fs.existsSync(vmDir)) {
        for (const name of fs.readdirSync(vmDir)) {
          if (/^vmware(-\d+)?\.log$/i.test(name)) {
            try { fs.unlinkSync(path.join(vmDir, name)); vmLogsRemoved++; } catch {}
          }
        }
      }
    } catch {}
  }

  let tempFilesRemoved = 0;
  try {
    const tmpDir = os.tmpdir();
    for (const name of fs.readdirSync(tmpDir)) {
      if (name.startsWith("claude-local-vm-")) {
        try { fs.rmSync(path.join(tmpDir, name), { recursive: true, force: true }); tempFilesRemoved++; } catch {}
      }
    }
  } catch {}

  const dnsRes = await execAsync("ipconfig", ["/flushdns"], 5000);
  const proxyCheck = await readWinProxyCleanStatus();
  const remaining = inspectLocalVmTraces();

  return {
    localVmOff: !running,
    knownHostsRemoved,
    vmLogsRemoved,
    tempFilesRemoved,
    dnsFlushed: dnsRes.ok,
    winProxyClean: proxyCheck.winProxyClean,
    remainingTraces: remaining
  };
}

async function safeStopLocalVmInternal(trackSteps = true) {
  const step = (name, st, detail) => { if (trackSteps) pushLocalVmStep(name, st, detail); };
  const initQ = await queryLocalVmRunning();
  if (!initQ.ok || initQ.running) {
    step("flush-vm", "running", "正在优雅关闭本地 VM 内应用并清理临时目录…");
    await localVmSshRun(
      "/usr/local/bin/claude-cage-desktop.sh stop >/dev/null 2>&1 || true; " +
      "pkill -TERM -u dev -x claude-desktop 2>/dev/null || true; " +
      "pkill -TERM -u dev -f chromium 2>/dev/null || true; " +
      "rm -rf /tmp/claude-vm-boot 2>/dev/null || true; sync",
      8000
    );
    step("flush-vm", "ok", "已通知本地 VM 内应用退出");

    step("power-off", "running", "正在安全关闭 独立配置（绝不影响其他虚拟机）…");
    await execAsync(VMRUN_EXE, ["-T", "ws", "stop", VMX_PATH, "soft"], 45000);
    let afterSoft = await queryLocalVmRunning();
    if (!afterSoft.ok || afterSoft.running) {
      step("power-off", "running", "软关机未确认完成，执行精准强制关机…");
      await execAsync(VMRUN_EXE, ["-T", "ws", "stop", VMX_PATH, "hard"], 20000);
      await new Promise((r) => setTimeout(r, 1500));
      afterSoft = await queryLocalVmRunning();
    }
    if (!afterSoft.ok || afterSoft.running) {
      const msg = !afterSoft.ok ? `无法确认关机状态（vmrun list 失败：${afterSoft.error}）` : "独立配置 关机未完成";
      step("power-off", "err", msg);
      return { ok: false, error: msg, cleanup: await cleanLocalVmTraces() };
    }
    step("power-off", "ok", "独立配置 已完全关机");
  } else {
    step("power-off", "ok", "独立配置 已处于关机状态");
  }

  localVmStartedBySession = false;
  if (CONN_MODE === "vps") {
    try { await sshRun("test -x /usr/local/libexec/claude-cage-seat && /usr/local/libexec/claude-cage-seat local-vm-leave >/dev/null 2>&1 || true", 6000); } catch {}
  }
  step("clean-traces", "running", "正在清理本地 VM 痕迹（known_hosts / VM 日志 / DNS 缓存）…");
  const cleanup = await cleanLocalVmTraces();
  step(
    "clean-traces",
    "ok",
    `已清理 known_hosts ${cleanup.knownHostsRemoved} 条、VM 日志 ${cleanup.vmLogsRemoved} 个、DNS 缓存已刷新`
  );
  return { ok: true, cleanup };
}

async function safeOpenLocalVmInternal({ stopVpsDesktop = true, openVmwareGui = true } = {}, ctx = {}) {
  if (!LOCAL_VM_IP || !LOCAL_VM_KEY || !fs.existsSync(LOCAL_VM_KEY)) throw Error('请先配置本地 VM 主机和密钥');
  if (!VMX_PATH || !fs.existsSync(VMX_PATH)) {
    throw new Error(`未找到本地 VM 文件：${VMX_PATH}`);
  }
  if (!fs.existsSync(NODE_ENV_PATH) || !fs.existsSync(APPLY_SH_PATH)) {
    throw new Error(`缺少本地节点配置脚本：${NODE_ENV_PATH} 或 ${APPLY_SH_PATH}`);
  }

  // Step 1: Single-client guard (fail-closed: check VPS collab lock first, NEVER kill active collab turn)
  if (stopVpsDesktop && CONN_MODE === "vps") {
    pushLocalVmStep("single-client", "running", "单端防封保护：先检查云端协同锁并安全停止远端 VPS 上的 Claude Desktop 与终端 CLI…");
    const enterRes = await sshRun("if [ -x /usr/local/libexec/claude-cage-seat ]; then /usr/local/libexec/claude-cage-seat local-vm-enter; else echo LOCAL_VM_LOCKED; fi", 10000);
    if (!enterRes.ok || !enterRes.stdout.includes("LOCAL_VM_LOCKED")) {
      throw new Error((enterRes.stderr || enterRes.stdout || "无法获取云端切换锁，已中止本地 VM 启动").trim());
    }
    ctx.vpsLocalVmLocked = true;
    for (const [sid, s] of [...sessions.entries()]) {
      if (s.agent === "claude") killSession(sid);
    }
    resetVncTunnel();
    const stopVpsRes = await sshRun(
      "/usr/local/bin/claude-cage-desktop.sh stop >/dev/null 2>&1 || true; " +
      "pgrep -u dev -x claude-desktop >/dev/null 2>&1 && echo STILL_RUNNING || echo VPS_STOPPED",
      10000
    );
    invalidateStatus();
    if (!stopVpsRes.ok || !stopVpsRes.stdout.includes("VPS_STOPPED")) {
      throw new Error(`无法确认远端 VPS 上的 Claude 已停止（${(stopVpsRes.stderr || stopVpsRes.stdout || "SSH 失败").trim()}），为防两端并发风控已中止开机`);
    }
    pushLocalVmStep("single-client", "ok", "已锁定云端并发保护并确认云端桌面停止，无并发冲突");
  }

  // Step 2: Headless silent boot (nogui) so user NEVER enters before Taiwan residential gate passes
  pushLocalVmStep("boot-headless", "running", "正在后台静默启动 独立配置（先校验环境再放行画面）…");
  ctx.didAttemptBoot = true;
  localVmStartedBySession = true;
  if (!(await isLocalVmRunning())) {
    const startRes = await execAsync(VMRUN_EXE, ["-T", "ws", "start", VMX_PATH, "nogui"], 60000);
    if (!startRes.ok) {
      throw new Error(`本地 VM 启动失败：${(startRes.stderr || startRes.stdout || "").trim()}`);
    }
  }
  pushLocalVmStep("boot-headless", "ok", "本地 VM 已后台开机（画面暂未放行）");

  // Step 3: Wait for local VM SSH (zero known_hosts pollution)
  pushLocalVmStep("wait-ssh", "running", `等待本地 VM SSH 就绪 (${LOCAL_VM_IP}:22)…`);
  let sshReady = false;
  for (let i = 0; i < 35; i++) {
    const probe = await localVmSshRun("echo READY", 4000);
    if (probe.ok && probe.stdout.includes("READY")) {
      sshReady = true;
      break;
    }
    await new Promise((r) => setTimeout(r, 2000));
  }
  if (!sshReady) {
    throw new Error(`等待本地 VM (${LOCAL_VM_IP}) SSH 超时（70s），已触发安全熔断关机`);
  }
  pushLocalVmStep("wait-ssh", "ok", "本地 VM SSH 加密通道就绪");

  // Step 4: Auto re-pull & apply Taiwan residential environment inside local VM
  pushLocalVmStep("apply-tw", "running", "正在本地 VM 内重新拉起指定出口（sing-box + tun0 + Kill Switch + 时区）…");
  const nodeEnvB64 = Buffer.from(fs.readFileSync(NODE_ENV_PATH, "utf8").replace(/\r\n/g, "\n"), "utf8").toString("base64");
  const applyShB64 = Buffer.from(fs.readFileSync(APPLY_SH_PATH, "utf8").replace(/\r\n/g, "\n"), "utf8").toString("base64");
  const customB64 = fs.existsSync(CUSTOM_OUTBOUND_PATH)
    ? Buffer.from(fs.readFileSync(CUSTOM_OUTBOUND_PATH, "utf8").replace(/\r\n/g, "\n"), "utf8").toString("base64")
    : "";

  const applyScript = [
    "set -euo pipefail",
    "TMPD=/tmp/claude-vm-boot",
    "rm -rf \"$TMPD\" && mkdir -p \"$TMPD\"",
    `printf '%s' '${nodeEnvB64}' | base64 -d > "$TMPD/node.env"`,
    `printf '%s' '${applyShB64}' | base64 -d > "$TMPD/02-apply-node.sh"`,
    customB64 ? `printf '%s' '${customB64}' | base64 -d > "$TMPD/outbound-custom.json"` : "true",
    "chmod 700 \"$TMPD/02-apply-node.sh\"",
    "sudo -n bash \"$TMPD/02-apply-node.sh\"",
    "rm -rf \"$TMPD\"",
    "echo APPLY_OK"
  ].join("\n") + "\n";

  const applyRes = await localVmSshRun("bash -s", 60000, applyScript);
  if (!applyRes.ok || !applyRes.stdout.includes("APPLY_OK")) {
    throw new Error(`指定出口环境拉起失败：${(applyRes.stderr || applyRes.stdout || "").trim().slice(-400)}`);
  }
  pushLocalVmStep("apply-tw", "ok", "指定出口隧道与 nftables Kill Switch 已重新拉起");

  // Step 5: Strict 6-point Pre-Open Verification Gate inside Local VM
  pushLocalVmStep("verify-env", "running", "正在执行 6 项防封环境核验（指定出口 AS3462 / Kill Switch / DNS / IPv6 / 时区）…");
  const verifyScript = `
set -uo pipefail
SB=$(systemctl is-active sing-box 2>/dev/null || echo inactive)
TUN=$(ip -o link show dev tun0 2>/dev/null | grep -q "UP" && echo up || echo down)
KS=$(sudo -n nft list table inet claude_killswitch >/dev/null 2>&1 && echo active || echo missing)
IPV6=$(cat /proc/sys/net/ipv6/conf/all/disable_ipv6 2>/dev/null || echo 0)
DNS=$(grep -qE '^nameserver[[:space:]]+1\\.1\\.1\\.1$' /etc/resolv.conf 2>/dev/null && echo locked || echo unlocked)
TZ=$(timedatectl show -p Timezone --value 2>/dev/null || cat /etc/timezone 2>/dev/null || echo unknown)
IPJSON=$(curl -4 -fsS --max-time 10 https://ipwho.is/ 2>/dev/null || true)
if ! echo "$IPJSON" | jq -e '.ip' >/dev/null 2>&1; then
  IPJSON=$(curl -4 -fsS --max-time 10 https://ipinfo.io/json 2>/dev/null | jq '{ip, country_code:.country, city, connection:{asn:(((.org//"")|capture("AS(?<n>[0-9]+)").n|tonumber?) // 0), org:(.org//"")}}' 2>/dev/null || true)
fi
[ -n "$IPJSON" ] || IPJSON='{}'
jq -n --arg sb "$SB" --arg tun "$TUN" --arg ks "$KS" --arg ipv6 "$IPV6" --arg dns "$DNS" --arg tz "$TZ" --argjson ip "$IPJSON" '{
  singBox: $sb,
  tun: $tun,
  killSwitch: $ks,
  ipv6Disabled: ($ipv6 == "1"),
  dns: $dns,
  timezone: $tz,
  exitIp: ($ip.ip // ""),
  country: ($ip.country_code // ""),
  city: ($ip.city // ""),
  asn: (($ip.connection.asn // 0) | tostring),
  org: ($ip.connection.org // $ip.connection.isp // "")
}'
`;
  const vRes = await localVmSshRun(verifyScript, 25000);
  if (!vRes.ok) {
    throw new Error(`环境核验命令执行失败：${(vRes.stderr || vRes.stdout || "").trim()}`);
  }
  let v;
  try {
    v = JSON.parse(vRes.stdout.trim());
  } catch {
    throw new Error(`环境核验输出解析失败：${vRes.stdout.trim().slice(0, 200)}`);
  }

  const failures = [];
  if (v.singBox !== "active") failures.push(`sing-box=${v.singBox}`);
  if (v.tun !== "up") failures.push(`tun0=${v.tun}`);
  if (v.killSwitch !== "active") failures.push(`killSwitch=${v.killSwitch}`);
  if (!v.ipv6Disabled) failures.push("IPv6 未禁用");
  if (v.dns !== "locked") failures.push("DNS 未锁定 1.1.1.1");
  if (v.timezone !== "Asia/Taipei") failures.push(`时区=${v.timezone} (期望 Asia/Taipei)`);
  if (!v.exitIp) failures.push("无法获取出口 IP");
  if (v.country !== "TW") failures.push(`出口国家=${v.country || "未知"} (期望 TW)`);
  if (v.asn !== "3462") failures.push(`出口 ASN=AS${v.asn || "0"} (期望 AS3462 台湾中华电信家宽)`);

  if (failures.length > 0) {
    throw new Error(`环境未达标，已拒绝开机放行：${failures.join(" · ")}`);
  }

  pushLocalVmStep(
    "verify-env",
    "ok",
    `全部通过：${v.exitIp} (${v.country} AS${v.asn} · ${v.city || "TW"}) · Kill Switch 生效 · DNS/IPv6/时区锁定`
  );

  // Step 6: Only now open VMware GUI for 独立配置
  localVmStartedBySession = true;
  if (openVmwareGui) {
    pushLocalVmStep("open-gui", "running", "环境已 100% 达标，正在打开本地 VMware 窗口…");
    launchViaShell(VMX_PATH);
    pushLocalVmStep("open-gui", "ok", "已放行并打开 独立配置 窗口");
  }

  return v;
}

async function attemptExit(policy, generation) {
  const blocked = () => shuttingDown || activityGeneration !== generation || activeUiClients.size > 0 ||
    activeHandlers > 0 || openResponses.size > 0 || mountChanging || localVmJob.busy || localVmStartedBySession ||
    accountChanges.busy() || accountManager.isBusy() || [...sessions.values()].some(s => s.alive) ||
    [wssPty,wssBrowser,wssDesktop].some(w => w.clients.size > 0) || mountJobsBusy();
  // A fresh installation has no execution owner or remote seat to stop. Closing
  // its last setup window must not leave an unreachable process blocking Start.
  if (!connectionReady) {
    if (settingsCurrent() && !blocked() && !localExecBackend.isLocal()) process.exit(0);
    return false;
  }
  return exitWhenIdle({ mode: CONN_MODE, policy, blocked,
    readSeat: async () => {
      if (!getLicenseStatus().valid) return null;
      const r = await sshRun('/usr/local/libexec/claude-cage-seat status',6000);
      return r.ok ? JSON.parse(r.stdout) : null;
    },
    readJobs: async () => {
      if (localExecBackend.isLocal()) return localExecBridge.listJobs();
      const st = await getMountDaemonStatus();
      if (st.state === 'stopped' && !st.unknown) return [];
      if (!st.running || st.legacy || st.unknown || st.busy || st.davTransfers !== 0) return null;
      const r = await tryDaemonLocalExec('/jobs',{method:'GET',timeoutMs:5000});
      return r?.ok ? r.data.jobs : null;
    },
    vmRunning: async () => {
      if (!getLicenseStatus().valid) return null;
      const r = await execAsync(VMRUN_EXE,['list'],8000);
      return r.ok && VMX_PATH ? r.stdout.toLowerCase().includes(VMX_PATH.toLowerCase()) : null;
    },
    commit: async (vm, action) => {
      // No automatic session kill, daemon stop, remote desktop stop or login cancellation.
      shuttingDown = true;
      try {
        if (vm) {
          const result = await execAsync(VMRUN_EXE,['-T','ws',action === 'suspend' ? 'suspend' : 'stop',VMX_PATH,'soft'],60000);
          if (!result.ok) return false;
        }
        if (localExecBackend.isLocal() && (await localExecBridge.cleanup())?.ok !== true) return false;
        resetVncTunnel();
        resetBrowserTunnel();
        process.exit(0);
      } finally { shuttingDown = false; }
    }
  });
}

function scheduleExitShutdown() {
  if (shuttingDown) return;
  cancelPendingExitShutdown();
  if (getExitPolicy() === 'keep') return;
  const generation = activityGeneration;
  exitShutdownTimer = setTimeout(() => {
    exitShutdownTimer = null;
    void attemptExit(getExitPolicy(), generation);
  },4000);
}

// Static resources must remain under their own roots, including through junctions.
function staticFileIn(base, target) {
  if (!target.startsWith(base + path.sep)) return false;
  try {
    const real = fs.realpathSync.native;
    const expected = path.resolve(real(__dirname),path.relative(__dirname,target));
    return path.relative(expected,real(target)) === '' && fs.statSync(target).isFile();
  } catch { return false; }
}

const server = http.createServer(async (req, res) => {
  if(!localRequest(req,PORT,!['GET','HEAD'].includes(req.method)))return sendJson(res,{ok:false,error:'仅接受本机同源请求'},403);
  res.setHeader('X-Frame-Options','DENY');
  res.setHeader('X-Content-Type-Options','nosniff');
  let urlObj;
  try {urlObj = new URL(req.url, 'http://'+HOST+':'+PORT);}catch{return sendJson(res,{ok:false},400);}
  const pathname = urlObj.pathname;

  if (shuttingDown) return sendJson(res, {ok:false,error:'控制服务正在退出，请稍后重新打开'},503);
  openResponses.add(res);
  res.once('close',()=>openResponses.delete(res));
  ++activeHandlers;
  // Any normal request from an active window cancels pending exit shutdown (safe F5 reload!)
  if (pathname !== "/api/app/window-closed") {
    cancelPendingExitShutdown();
  }

  try {
    if (pathname === "/api/app/lifecycle" && req.method === "GET") {
      res.writeHead(200, {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache, no-store",
        "Connection": "keep-alive",
        "X-Accel-Buffering": "no"
      });
      res.write(": connected\n\n");
      activeUiClients.add(res);
      cancelPendingExitShutdown();
      const ping = setInterval(() => {
        try { res.write(": ping\n\n"); } catch {}
      }, 25000);
      req.on("close", () => {
        clearInterval(ping);
        activeUiClients.delete(res);
        if (activeUiClients.size === 0) {
          scheduleExitShutdown();
        }
      });
      return;
    }
    if (pathname === "/api/app/window-closed" && req.method === "POST") {
      if (activeUiClients.size === 0) scheduleExitShutdown();
      return sendJson(res, { ok: true, exitPolicy: getExitPolicy() });
    }
    if (pathname === "/vendor/xterm.js") {
      res.writeHead(200, { "Content-Type": MIME[".js"] });
      return fs.createReadStream(path.join(__dirname, "node_modules/@xterm/xterm/lib/xterm.js")).pipe(res);
    }
    if (pathname === "/vendor/xterm.css") {
      res.writeHead(200, { "Content-Type": MIME[".css"] });
      return fs.createReadStream(path.join(__dirname, "node_modules/@xterm/xterm/css/xterm.css")).pipe(res);
    }
    if (pathname === "/vendor/addon-fit.js") {
      res.writeHead(200, { "Content-Type": MIME[".js"] });
      return fs.createReadStream(path.join(__dirname, "node_modules/@xterm/addon-fit/lib/addon-fit.js")).pipe(res);
    }
    if (pathname.startsWith("/vendor/novnc/")) {
      const sub = pathname.slice("/vendor/novnc/".length);
      const base = path.resolve(path.join(__dirname, "node_modules/@novnc/novnc"));
      const target = path.resolve(path.join(base, sub));
      if (!staticFileIn(base, target)) {
        res.writeHead(404); return res.end("Not Found");
      }
      const ext = path.extname(target);
      res.writeHead(200, { "Content-Type": MIME[ext] || "application/octet-stream" });
      return fs.createReadStream(target).pipe(res);
    }

    // ---- License Gate Endpoints (always accessible before activation) ----
    if (pathname === "/api/license/status" && req.method === "GET") {
      return sendJson(res, getLicenseStatus());
    }
    if (pathname === "/api/license/activate" && req.method === "POST") {
      const body = await readBody(req);
      const st = activateLicenseKey(body.key || "");
      if(st.valid && connectionReady)operations.start();
      return sendJson(res, st, st.valid ? 200 : 400);
    }
    if (pathname === "/api/license/clear" && req.method === "POST") {
      operations.stop();
      return sendJson(res, clearLicenseKey());
    }

    // Enforce valid non-expired Ed25519 license on ALL protected /api/* routes
    if (pathname.startsWith("/api/")) {
      const lic = getLicenseStatus();
      if (!lic.valid) {
        return sendJson(res, { error: "LICENSE_REQUIRED", message: lic.message, license: lic }, 403);
      }
    }

    if (pathname.startsWith('/api/') && !settingsCurrent()) return sendJson(res,{ok:false,error:'连接配置已变化，请重启后核对'},409);
    if (!connectionReady && pathname.startsWith('/api/') && pathname !== '/api/app-config') return sendJson(res,{ok:false,error:'请先在设置中配置连接并重启'},409);
    if (pathname.startsWith('/api/operations/')) {
      const parts=pathname.split('/');
      if(parts.length!==5||req.method!=='POST')return sendJson(res,{ok:false,error:'操作请求无效'},400);
      try {
        const body=await jsonRequest(req,parts[3]==='updates'?786432:32768);
        if(parts[3]==='history-share' && (CONN_MODE!=='vps'||accountChanges.busy()||accountManager.isBusy())) throw Error();
        const result=await operations.handle(parts[3],parts[4],body);
        if(shuttingDown||!settingsCurrent()||!getLicenseStatus().valid)throw Error();
        return sendJson(res,{...result,ok:true});
      }catch{
        const errors={'history-share':'请核对账号隔离、空闲席位、会话内容和预览有效期',devices:'请核对手机签名、设备指纹和有效期；强制审批须保留至少一台设备',updates:'请核对安装清单、签名公钥、更新来源和有效期',monitor:'请核对巡检存储、区间和通知配置',experiments:'请核对实验记录、标签和数值字段'};
        return sendJson(res,{ok:false,error:Object.hasOwn(errors,parts[3])?errors[parts[3]]:'请求未确认，请刷新核对'},409);
      }
    }
    // Diagnostic export contains only filtered evidence.
    if (pathname === '/api/maintenance/report' && req.method === 'GET') {
      const daemon = CONN_MODE === 'vps' ? await getMountDaemonStatus({ live: urlObj.searchParams.get('live') === '1' }) : null;
      return sendJson(res, { schema:1, at:Date.now(), app:runningBuild, mode:CONN_MODE === 'vps' ? 'vps':'vmware',
        mount:mountSummary(daemon), ...health.snapshot() });
    }
    // Portable Runtime Config (VMware or Remote VPS / IP / SSH Port / exitPolicy)
    if (pathname === "/api/app-config" && req.method === "GET") {
      return sendJson(res, { ...appCfg, configured:connectionReady, connectionMode: CONN_MODE, sshPort: SSH_PORT, exitPolicy: getExitPolicy() });
    }
    if (pathname === "/api/app-config" && req.method === "POST") {
      const body = await readBody(req);
      const next = connectionUpdate(appCfg, body);
      if(next && ('localVmIp' in body || 'localVmKey' in body)) {
        const {localVmIp,localVmKey}=body;
        if(typeof localVmIp!=='string'||typeof localVmKey!=='string'||!!localVmIp!==!!localVmKey||
          (localVmIp && (!/^[a-zA-Z0-9][a-zA-Z0-9.:-]*$/.test(localVmIp)||!path.isAbsolute(localVmKey)||localVmIp===next.vmIp)))return sendJson(res,{ok:false,error:'备用虚拟机须单独填写主机和密钥绝对路径，或同时留空'},400);
        Object.assign(next,{localVmIp,localVmKey});
      }
      if (!next) return sendJson(res, {ok:false, error:'连接参数无效，请核对模式、主机、端口和密钥配置'}, 400);
      const exitPolicy = ["shutdown", "suspend", "keep"].includes(body.exitPolicy) ? body.exitPolicy : getExitPolicy();
      const saved = await withSettingsLock(APP_DATA_DIR,'mount-daemon.starting', () => saveAppConfig({ ...next, exitPolicy }, res));
      if (saved.restart) res.once('close', () => process.exit(0));
      return sendJson(res, saved, saved.ok ? 200 : 409);
    }

    // Native Windows Folder Picker dialog (so users never need to type local paths manually)
    if (pathname === "/api/local/pick-folder" && req.method === "POST") {
      const ps = [
        "Add-Type -AssemblyName System.Windows.Forms;",
        "$f = New-Object System.Windows.Forms.Form;",
        "$f.TopMost = $true; $f.StartPosition = 'CenterScreen'; $f.ShowInTaskbar = $false;",
        "$d = New-Object System.Windows.Forms.FolderBrowserDialog;",
        "$d.Description = '选择要直接挂载给云端 Claude 读写的本机文件夹';",
        "$d.UseDescriptionForTitle = $true;",
        "if ($d.ShowDialog($f) -eq [System.Windows.Forms.DialogResult]::OK) { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8; Write-Output $d.SelectedPath }",
        "$f.Dispose()"
      ].join(" ");
      const r = await execAsync("powershell.exe", ["-NoProfile", "-STA", "-Command", ps], 120000);
      const picked = (r.stdout || "").trim();
      return sendJson(res, { ok: !!picked, path: picked });
    }

    // ---------- Zero-Upload Live Windows Folder Mount (Reverse SSH + Local WebDAV + VPS rclone FUSE) ----------
    if (pathname === "/api/live-mount/list" && req.method === "GET") {
      const st = CONN_MODE === "vps" ? await getMountDaemonStatus({ live: true }) : { mounted: false, state: "standby" };
      return sendJson(res, {
        mounted: st.mounted === true, state: st.state, running: st.running, busy: st.busy,
        unknown: st.unknown, tunnelUp: st.tunnelUp, remoteMounted: st.remoteMounted,
        instanceId: st.instanceId, expiresAt: st.expiresAt, version: st.version, error: st.error,
        mounts: loadLiveMounts().map((m) => ({ ...m, remotePath: `/home/dev/win-mount/${m.name}` }))
      });
    }
    if (pathname === "/api/workspace/resolve-local" && req.method === "POST") {
      const body = await readBody(req);
      const r = await resolveAndEnsureLocalWorkspace({
        localPath: body.localPath,
        name: body.name || "",
        readOnly: Boolean(body.readOnly)
      });
      return sendJson(res, r, r.ok ? 200 : 400);
    }
    if (pathname === "/api/live-mount/add" && req.method === "POST") {
      const body = await readBody(req);
      const r = await resolveAndEnsureLocalWorkspace({
        localPath: body.localPath,
        name: body.name || "",
        readOnly: Boolean(body.readOnly)
      });
      return sendJson(res, r, r.ok ? 200 : 400);
    }
    if (pathname === "/api/live-mount/reconnect" && req.method === "POST") {
      const body = await readBody(req);
      const r = await changeMount(() => ensureLiveWinMount({ instanceId: body.instanceId }));
      return sendJson(res, {
        ok: r.ok,
        mounted: r.mounted,
        error: r.error,
        mounts: loadLiveMounts().map((m) => ({ ...m, remotePath: `/home/dev/win-mount/${m.name}` }))
      });
    }
    if (pathname === "/api/live-mount/remove" && req.method === "POST") {
      const body = await readBody(req);
      const r = await changeMount(() => removeLiveMount(body.id, body.instanceId));
      return sendJson(res, r, r.ok ? 200 : r.status || 409);
    }

    // Local compute owner is fixed at startup. Only explicit local mode returns null.
    if (pathname === "/api/local-exec/status" && req.method === "GET") {
      const live = urlObj.searchParams.get("live") === "1";
      const d = await tryDaemonLocalExec(live ? "/status?live=1" : "/status", { method: "GET", timeoutMs: live ? 15000 : 6000 });
      if (d) return sendJson(res, d.data ?? { ok: d.ok }, d.status || (d.ok ? 200 : 500));
      return sendJson(res, await localExecBridge.getStatus({ live }));
    }
    if (pathname === "/api/local-exec/config" && req.method === "POST") {
      const body = await readBody(req);
      const payload = {
        enabled: body.enabled,
        allowReadOnlyExec: body.allowReadOnlyExec
      };
      const d = await tryDaemonLocalExec("/config", { method: "POST", body: payload, timeoutMs: 25000 });
      if (d) return sendJson(res, d.data, d.status);
      const st = await localExecBridge.setConfig(payload);
      return sendJson(res, st, st.ok ? 200 : 409);
    }
    if (pathname === "/api/local-exec/reconnect" && req.method === "POST") {
      const d = await tryDaemonLocalExec("/reconnect", { method: "POST", body: {}, timeoutMs: 25000 });
      if (d) return sendJson(res, d.data ?? { ok: d.ok }, d.status || (d.ok ? 200 : 500));
      const r = await localExecBridge.reconnect();
      return sendJson(res, r, r.ok ? 200 : 500);
    }
    if (pathname === "/api/local-exec/env" && req.method === "GET") {
      const refresh = urlObj.searchParams.get("refresh") === "1";
      const d = await tryDaemonLocalExec(refresh ? "/env?refresh=1" : "/env", { method: "GET", timeoutMs: 20000 });
      if (d) return sendJson(res, d.data ?? { ok: d.ok }, d.status || (d.ok ? 200 : 500));
      const env = await localExecBridge.getEnv(refresh);
      return sendJson(res, env);
    }
    if (pathname === "/api/local-exec/jobs" && req.method === "GET") {
      const d = await tryDaemonLocalExec("/jobs", { method: "GET", timeoutMs: 8000 });
      if (d) return sendJson(res, d.data ?? { ok: d.ok }, d.status || (d.ok ? 200 : 500));
      return sendJson(res, { ok: true, jobs: localExecBridge.listJobs() });
    }
    if (pathname === "/api/local-exec/logs" && req.method === "GET") {
      const id = String(urlObj.searchParams.get("id") || "").trim();
      const tail = parseInt(urlObj.searchParams.get("tail") || "24000", 10) || 24000;
      const d = await tryDaemonLocalExec(`/logs?id=${encodeURIComponent(id)}&tail=${tail}`, { method: "GET", timeoutMs: 8000 });
      if (d) return sendJson(res, d.data ?? { ok: d.ok }, d.status || (d.ok ? 200 : 404));
      const r = localExecBridge.getJobLogs(id, tail);
      return sendJson(res, r, r.ok ? 200 : 404);
    }
    if (pathname === "/api/local-exec/kill" && req.method === "POST") {
      const body = await readBody(req);
      const id = String(body.id || "").trim();
      const d = await tryDaemonLocalExec("/kill", { method: "POST", body: { id }, timeoutMs: 10000 });
      if (d) return sendJson(res, d.data ?? { ok: d.ok }, d.status || (d.ok ? 200 : 404));
      const r = await localExecBridge.killJob(id);
      return sendJson(res, r, r.ok ? 200 : r.job ? 409 : 404);
    }
    if (pathname === "/api/local-exec/kill-all" && req.method === "POST") {
      const d = await tryDaemonLocalExec("/kill-all", { method: "POST", body: {}, timeoutMs: 10000 });
      if (d) return sendJson(res, d.data ?? { ok: d.ok }, d.status || (d.ok ? 200 : 500));
      const r = await localExecBridge.killAll();
      return sendJson(res, r, r.ok ? 200 : 409);
    }
    if (pathname === "/api/local-exec/test" && req.method === "POST") {
      const d = await tryDaemonLocalExec("/test", { method: "POST", body: {}, timeoutMs: 30000 });
      if (d) return sendJson(res, d.data ?? { ok: d.ok }, d.status || (d.ok ? 200 : 500));
      const r = await localExecBridge.runSelfTest();
      return sendJson(res, r, r.ok ? 200 : 500);
    }

    // ---------- Multi-Agent Collaboration Control Panel (AgentCollab <-> Cage-Claude) ----------
    if (pathname === "/api/collab/status" && req.method === "GET") {
      const localBytes = readSettings(COLLAB_PROJECTS_FILE);
      const mappingBytes = readSettings(LIVE_MOUNTS_FILE);
      const execPolicy = getProjectExecPolicy(APP_DATA_DIR);
      const localAllowed = loadCollabAllowlist().map((entry) => ({
        ...entry, localExec: entry.localExec && !projectExecError(execPolicy, entry.path),
      }));
      const liveMounts = loadLiveMounts().map((m) => ({ ...m, remotePath: `/home/dev/win-mount/${m.name}` }));
      const bindings = listBindings(COLLAB_BINDINGS_DIR);
      const mountDaemon = await getMountDaemonStatus({ live: CONN_MODE === "vps" });
      const acpConfig = {
        command: process.execPath,
        args: [path.join(__dirname, "collab", "cage-acp.mjs")],
        env: { CAGE_PINNED_MEMBER: "1" },
      };
      if (CONN_MODE !== "vps") {
        return sendJson(res, {
          ok: true, vpsMode: false, mountDaemon, seat: null, claudeLoggedIn: null,
          localAllowed, remoteAllowed: [], liveMounts, sessions: [], bindings, acpConfig,
        });
      }
      const probeCmd = [
        'SEAT=$(/usr/local/libexec/claude-cage-seat status 2>/dev/null || true)',
        'echo "$SEAT" | jq -e "type == \\"object\\"" >/dev/null 2>&1 || SEAT="{}"',
        'SESS=$(/usr/local/libexec/claude-cage-collab --status 2>/dev/null || true)',
        'echo "$SESS" | jq -e "type == \\"object\\"" >/dev/null 2>&1 || SESS=\'{"sessions":[]}\'',
        'ALLOW=$(cat /etc/claude-cage/collab-projects.json 2>/dev/null || true)',
        'echo "$ALLOW" | jq -e "type == \\"array\\"" >/dev/null 2>&1 || ALLOW="null"',
        `${ACTIVE_ENV_SOURCE_CMD} || true`,
        'AUTH=$(/home/dev/.local/bin/claude auth status </dev/null 2>/dev/null || true)',
        'echo "$AUTH" | jq -e "type == \\"object\\"" >/dev/null 2>&1 || AUTH="{}"',
        'jq -n --argjson seat "$SEAT" --argjson sess "$SESS" --argjson allow "$ALLOW" --argjson auth "$AUTH" --arg accid "${CLAUDE_CAGE_ACCOUNT_ID:-default}" \'{seat:$seat, sessions:($sess.sessions // []), remoteAllowed:$allow, claudeLoggedIn:(if ($auth.loggedIn|type)=="boolean" then $auth.loggedIn else null end), claudeEmail:($auth.email // ""), claudeAccountId:$accid}\''
      ].join("\n");
      const r = await sshRun(probeCmd, 12000);
      let remote = { seat: null, sessions: [], remoteAllowed: null, claudeLoggedIn: null, claudeEmail: "", claudeAccountId: "default" };
      if (r.ok) {
        try {
          const parsed = JSON.parse(r.stdout.trim());
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) remote = parsed;
        } catch {}
      }
      const current = r.ok && settingsCurrent();
      const seat = current ? enrichSeatStatus(remote.seat) : null;
      let authorization = observation('authorization','unknown');
      try {
        if (current && !execPolicy.error && localBytes !== null && mappingBytes !== null &&
            !mountChanging && !fs.existsSync(path.join(APP_DATA_DIR,'live-mounts.lock')) && !fs.existsSync(path.join(APP_DATA_DIR,'collab-projects.lock')) &&
            readSettings(COLLAB_PROJECTS_FILE) === localBytes && readSettings(LIVE_MOUNTS_FILE) === mappingBytes &&
            JSON.stringify(execPolicy) === JSON.stringify(getProjectExecPolicy(APP_DATA_DIR))) {
          authorization = authorizationObservation(mappedProjects(localAllowed),remote.remoteAllowed);
        }
      } catch { /* incomplete mapping is not an empty authorization list */ }
      const login = current && typeof remote.claudeLoggedIn === 'boolean' ? remote.claudeLoggedIn : null;
      syncCollabStateSnapshot({
        cageUiRunning: true,
        cageUiUrl: `http://127.0.0.1:${PORT}`,
        seat:current ? remote.seat : null,
        readOnly:{schema:1,authorization,seat:seatObservation(current ? remote.seat : null),
          account:observation('account',login === null ? 'unknown' : login ? 'logged-in' : 'logged-out')},
      });
      return sendJson(res, {
        ok: r.ok,
        vpsMode: true,
        error: r.ok ? "" : (r.stderr || r.stdout || "无法读取远端协同状态").trim(),
        mountDaemon,
        seat,
        claudeLoggedIn: login,
        claudeEmail: remote.claudeEmail || "",
        claudeAccountId: remote.claudeAccountId || "default",
        localAllowed,
        remoteAllowed: Array.isArray(remote.remoteAllowed) ? remote.remoteAllowed : [],
        liveMounts,
        sessions: Array.isArray(remote.sessions) ? remote.sessions : [],
        bindings,
        acpConfig,
      });
    }
    if (pathname === "/api/collab/allow" && req.method === "POST") {
      if (CONN_MODE !== "vps") return sendJson(res, { ok: false, error: "多 Agent 协同仅支持 VPS 模式" }, 400);
      const body = await jsonRequest(req);
      if (!['ro','rw'].includes(body.mode)||typeof body.localPath!=='string'||[body.localExec,body.autoMount].some(v=>v!==undefined&&typeof v!=='boolean')||(body.localExec && body.mode!=='rw')) return sendJson(res,{ok:false,error:'授权参数无效'},400);
      const localPath = stripSurroundingQuotes(body.localPath || "");
      const mode = body.mode;
      if (!localPath || !path.isAbsolute(localPath) || !fs.existsSync(localPath) || !fs.statSync(localPath).isDirectory()) {
        return sendJson(res, { ok: false, error: "目录路径无效或不存在" }, 400);
      }
      const real = fs.realpathSync.native(localPath);
      return await queueProjectUpdate(async (list, expected) => {
        const existing = list.find((e) => fs.existsSync(e.path) && fs.realpathSync.native(e.path).toLowerCase() === real.toLowerCase());
        const plan = planProjectExec(getProjectExecPolicy(APP_DATA_DIR), real, existing, body);
        const nextLocalExec = plan.localExec;
        if(body.localExec===true&&!plan.grant) return sendJson(res,{ok:false,error:'当前策略拒绝算力，未执行挂载或授权'},409);
        const approval=plan.grant ? operations.authorize(real,expected,body) : {};
        if(approval.request) return sendJson(res,{ok:false,request:approval.request,project:real},409);
        if(body.proof && !approval.approved) return sendJson(res,{ok:false,error:'审批条件已变化，请重新核对'},409);
        // A failed mount or sync cannot remove a refusal or grant new access.
        if (plan.blockBeforeSync) setProjectExecDenied(APP_DATA_DIR, real, true);
        if (body.autoMount === true) {
          const matchedMount = findDeepestLiveMountForRealPath(real, loadLiveMounts());
          if (!matchedMount || matchedMount.ambiguous || (mode === "rw" && matchedMount.mount.readOnly)) {
            const ens = await resolveAndEnsureLocalWorkspace({ localPath: real, readOnly: mode !== "rw" });
            if (!ens.ok) return sendJson(res, { ok: false, error: ens.error || "自动挂载本机目录失败", computeImpact: await projectComputeImpact(real) }, 400);
          }
        }
        if (existing) Object.assign(existing, { mode, localExec: nextLocalExec });
        else list.push({ path: real, mode, localExec: nextLocalExec });
        return updateProjectAccess(list, real, plan.grant, res, expected, approval.approved);
      });
    }
    if (pathname === "/api/collab/revoke" && req.method === "POST") {
      if (CONN_MODE !== "vps") return sendJson(res, { ok: false, error: "多 Agent 协同仅支持 VPS 模式" }, 400);
      const body = await readBody(req);
      const localPath = stripSurroundingQuotes(body.localPath || "");
      if (!localPath || !path.isAbsolute(localPath)) return sendJson(res, { ok: false, error: "请提供要撤销的目录绝对路径" }, 400);
      const target = fs.existsSync(localPath) ? fs.realpathSync.native(localPath) : path.resolve(localPath);
      return await queueProjectUpdate(async (entries, expected) => {
        setProjectExecDenied(APP_DATA_DIR, target, true);
        const list = entries.filter(
          (e) => path.relative(target, fs.existsSync(e.path) ? fs.realpathSync.native(e.path) : path.resolve(e.path)) !== ""
        );
        return updateProjectAccess(list, target, false, res, expected);
      });
    }
    if (pathname === "/api/collab/resolve" && req.method === "POST") {
      if (CONN_MODE !== "vps") return sendJson(res, { ok: false, error: "多 Agent 协同仅支持 VPS 模式" }, 400);
      const body = await readBody(req);
      const sid = String(body.sessionId || "").trim();
      const action = body.action === "accept" ? "accept" : (body.action === "reset" ? "reset" : "");
      if (!COLLAB_UUID_RE.test(sid) || !action) {
        return sendJson(res, { ok: false, error: "参数无效：需要合法 sessionId 与 accept/reset" }, 400);
      }
      const extra = body.force === true ? " --force" : "";
      const r = await sshRun(`/usr/local/libexec/claude-cage-collab --resolve ${sid} --action ${action}${extra}`, 10000);
      if (!r.ok) return sendJson(res, { ok: false, error: (r.stderr || r.stdout || "恢复失败").trim() }, 400);
      let record = null;
      try { record = JSON.parse(r.stdout.trim()); } catch {}
      return sendJson(res, { ok: true, record });
    }
    if (pathname === "/api/collab/unbind" && req.method === "POST") {
      const body = await readBody(req);
      const target = String(body.target || "").trim();
      try {
        const result = resetBinding(COLLAB_BINDINGS_DIR, target);
        return sendJson(res, { ok: true, result });
      } catch (err) {
        return sendJson(res, { ok: false, error: String(err?.message || err) }, 400);
      }
    }
    if (pathname === "/api/collab/mount-daemon" && req.method === "POST") {
      const body = await readBody(req);
      const action = String(body.action || "status");
      if (["start", "remount", "stop"].includes(action)) {
        const r = await changeMount(() => {
          if (mountJobsBusy()) return { ok: false, status: 409, error: "有执行任务，拒绝更改后台服务" };
          if (action === "stop") return stopMountDaemon({ instanceId: body.instanceId });
          return ensureMountDaemon({ ensureMounted: true, reuse: action === "start", instanceId: body.instanceId });
        });
        return sendJson(res, r, r.ok ? 200 : r.status || 409);
      }
      return sendJson(res, await getMountDaemonStatus({ live: CONN_MODE === "vps" }));
    }

    // ---------- Single-Project Bidirectional SSH Sync (for Remote VPS Mode) ----------
    if (pathname === "/api/sync/list" && req.method === "GET") {
      return sendJson(res, { items: loadSyncItems() });
    }
    if (pathname === "/api/sync/add" && req.method === "POST") {
      const body = await readBody(req);
      const localPath = String(body.localPath || "").trim();
      const name = String(body.name || path.basename(localPath) || "project").replace(/[^A-Za-z0-9_.一-龥-]/g, "_");
      if (!localPath || !fs.existsSync(localPath) || !fs.statSync(localPath).isDirectory()) {
        return sendJson(res, { ok: false, error: "本机项目文件夹不存在" }, 400);
      }
      const remotePath = String(body.remotePath || `/home/dev/projects/${name}`).trim();
      const items = loadSyncItems();
      const id = `sync_${Date.now()}`;
      items.push({ id, name, localPath, remotePath, lastSyncAt: 0 });
      saveSyncItems(items);
      const pushRes = await syncPushProject(localPath, remotePath);
      if (pushRes.ok) {
        items[items.length - 1].lastSyncAt = Date.now();
        saveSyncItems(items);
        if (!projects.some((p) => p.path === remotePath)) {
          projects.push({ id: `p_${Date.now()}`, name: `☁ ${name}`, path: remotePath, pinned: false });
          saveProjects();
        }
      }
      return sendJson(res, { ok: pushRes.ok, error: pushRes.error, items });
    }
    if (pathname === "/api/sync/push" && req.method === "POST") {
      const body = await readBody(req);
      const items = loadSyncItems();
      const it = items.find((x) => x.id === body.id);
      if (!it) return sendJson(res, { ok: false, error: "未找到同步项" }, 404);
      const r = await syncPushProject(it.localPath, it.remotePath);
      if (r.ok) { it.lastSyncAt = Date.now(); saveSyncItems(items); }
      return sendJson(res, { ok: r.ok, error: r.error, items });
    }
    if (pathname === "/api/sync/pull" && req.method === "POST") {
      const body = await readBody(req);
      const items = loadSyncItems();
      const it = items.find((x) => x.id === body.id);
      if (!it) return sendJson(res, { ok: false, error: "未找到同步项" }, 404);
      const r = await syncPullProject(it.localPath, it.remotePath);
      if (r.ok) { it.lastSyncAt = Date.now(); saveSyncItems(items); }
      return sendJson(res, { ok: r.ok, error: r.error, items });
    }
    if (pathname === "/api/sync/remove" && req.method === "POST") {
      const body = await readBody(req);
      const next = loadSyncItems().filter((x) => x.id !== body.id);
      saveSyncItems(next);
      return sendJson(res, { ok: true, items: next });
    }

    // ---------- Claude Account Management (VPS-only credentials & OAuth PTY bridge) ----------
    if (pathname === "/api/accounts/status" && req.method === "GET") {
      const data = await accountChanges.status();
      return sendJson(res, { ...data, connectionMode: CONN_MODE, hostIp: VM_IP });
    }
    if (pathname === "/api/accounts/login/status" && req.method === "GET") {
      return sendJson(res, { ok: true, login: accountManager.getLoginStatus() });
    }
    if (pathname.startsWith("/api/accounts/") && req.method === "POST") {
      const busy = () => sendJson(res, { ok: false, code: "SEAT_BUSY", error: "正在核对账号切换，请稍后刷新" }, 409);
      if (accountChanges.busy() || operations.historyBusy()) return busy();
      const epoch = accountManager.connectionEpoch();
      const body = await readBody(req);
      // The request may have stalled while the host changed or a switch began.
      if (epoch !== accountManager.connectionEpoch()) {
        return sendJson(res, { ok: false, code: "STATE_CHANGED", error: "连接已变化，请刷新后重新确认" }, 409);
      }
      if (accountChanges.busy() || operations.historyBusy()) return busy();
      if (!body || typeof body !== "object" || Array.isArray(body)) {
        return sendJson(res, { ok: false, error: "账号请求格式错误" }, 400);
      }
      if (pathname === "/api/accounts/add") {
        const add = () => accountManager.addAccount({
          name: body.name,
          id: body.id,
          note: body.note,
          inheritPrefs: body.inheritPrefs !== false,
          activate: body.activate === true,
        });
        const data = body.activate === true ? await accountChanges.change("add", body, add) : await add();
        return sendJson(res, data, data.ok ? 200 : 400);
      }
      if (pathname === "/api/accounts/update") {
        const data = await accountManager.updateAccount({ id: body.id, name: body.name, note: body.note });
        return sendJson(res, data, data.ok ? 200 : 400);
      }
      if (pathname === "/api/accounts/switch") {
        const data = await accountChanges.change("switch", body, () => accountManager.switchAccount({ id: body.id }));
        const status = data.ok ? 200 : (data.code === "SEAT_BUSY" ? 409 : 400);
        return sendJson(res, data, status);
      }
      if (pathname === "/api/accounts/logout") {
        const data = await accountManager.logoutAccount({ id: body.id });
        return sendJson(res, data, data.ok ? 200 : 400);
      }
      if (pathname === "/api/accounts/remove") {
        const data = await accountChanges.change("remove", body, () => accountManager.removeAccount({ id: body.id, purgeFiles: body.purgeFiles === true }));
        const status = data.ok ? 200 : (data.code === "SEAT_BUSY" ? 409 : 400);
        return sendJson(res, data, status);
      }
      if (pathname === "/api/accounts/env") {
        const data = await accountManager.setAccountEnv({
          id: body.id,
          apiKey: body.apiKey,
          clearApiKey: Boolean(body.clearApiKey),
          baseUrl: body.baseUrl,
          authToken: body.authToken,
          clearAuthToken: Boolean(body.clearAuthToken),
          defaultModel: body.defaultModel,
          clearAll: Boolean(body.clearAll),
        });
        return sendJson(res, data, data.ok ? 200 : 400);
      }
      if (pathname === "/api/accounts/shared-history") {
        const data = await accountChanges.change("shared-history", body, () => accountManager.setSharedHistory({ enabled: body.enabled }));
        const status = data.ok ? 200 : (data.code === "SEAT_BUSY" ? 409 : 400);
        return sendJson(res, data, status);
      }
      if (pathname === "/api/accounts/login/start") {
        if (typeof body.id !== "string" || !body.id.trim()) return sendJson(res, { ok: false, error: "请明确选择登录账号" }, 400);
        const data = await accountManager.startLogin({
          id: body.id,
          method: body.method || "claudeai",
          email: body.email || "",
        });
        return sendJson(res, data, data.ok ? 200 : 400);
      }
      if (pathname === "/api/accounts/login/input") {
        const data = accountManager.sendLoginInput({ sessionId: body.sessionId, accountId: body.accountId, linkRevision: body.linkRevision, code: body.code });
        return sendJson(res, data, data.ok ? 200 : 400);
      }
      if (pathname === "/api/accounts/login/cancel") {
        const data = accountManager.cancelLogin({ sessionId: body.sessionId, accountId: body.accountId });
        return sendJson(res, data, data.ok ? 200 : 409);
      }
    }

    // ---------- Cage Doctor (10-point Health Check + Auto-Heal), MCP Manager & Usage ----------
    if (pathname === "/api/doctor" && req.method === "GET") {
      const report = await doctorMcp.runDoctor();
      return sendJson(res, report);
    }
    if (pathname === "/api/doctor/fix" && req.method === "POST") {
      const body = await readBody(req);
      const result = await doctorMcp.runDoctorFix(body.action);
      return sendJson(res, result, result.ok ? 200 : 400);
    }
    if (pathname === "/api/mcp/list" && req.method === "GET") {
      const data = await doctorMcp.listMcpServers();
      return sendJson(res, data, data.ok ? 200 : 500);
    }
    if (pathname === "/api/mcp/add" && req.method === "POST") {
      const body = await readBody(req);
      const data = await doctorMcp.addMcpServer(body);
      return sendJson(res, data, data.ok ? 200 : 400);
    }
    if (pathname === "/api/mcp/remove" && req.method === "POST") {
      const body = await readBody(req);
      const data = await doctorMcp.removeMcpServer({ name: body.name, scope: body.scope });
      return sendJson(res, data, data.ok ? 200 : 400);
    }
    if (pathname === "/api/usage/summary" && req.method === "GET") {
      const data = await doctorMcp.getUsageSummary();
      return sendJson(res, data, data.ok ? 200 : 500);
    }
    if (pathname === "/api/usage/quota" && req.method === "GET") {
      const force = urlObj.searchParams.get("force") === "1";
      const data = await doctorMcp.getAccountQuota({ force });
      return sendJson(res, data, data.ok ? 200 : (data.offline ? 503 : 502));
    }

    // Dedicated 1:1 HiDPI Isolated Chromium Browser (Same Track 1 Taiwan HiNet environment, :21 Xvnc)
    if (pathname === "/api/browser/start" && req.method === "POST") {
      if (!(await isVmRunning())) return sendJson(res, { ok: false, error: "主机未启动" }, 400);
      const body = await readBody(req);
      const w = Math.max(800, Math.min(3840, parseInt(body.width || "1280", 10)));
      const h = Math.max(560, Math.min(2160, parseInt(body.height || "800", 10)));
      const dpr = Math.max(1, Math.min(1.5, Number(body.dpr) || 1.25)).toFixed(2);
      const url = String(body.url || "").trim();
      const safeUrl = /^https?:\/\//i.test(url) ? url : "about:blank";
      const r = await sshRun(`/usr/local/bin/claude-cage-browser.sh start ${w} ${h} ${dpr} ${shellQuote(safeUrl)}`, 25000);
      const output = (r.stdout + "\n" + r.stderr).trim();
      return sendJson(res, { ok: r.ok, alreadyRunning: r.ok && r.stdout.includes("ALREADY_RUNNING"), output });
    }
    if (pathname === "/api/browser/resize" && req.method === "POST") {
      const body = await readBody(req);
      const w = Math.max(800, Math.min(3840, parseInt(body.width || "1280", 10)));
      const h = Math.max(560, Math.min(2160, parseInt(body.height || "800", 10)));
      const r = await sshRun(`/usr/local/bin/claude-cage-browser.sh resize ${w} ${h}`, 8000);
      return sendJson(res, { ok: r.ok, output: r.stdout.trim() });
    }
    if (pathname === "/api/browser/open-url" && req.method === "POST") {
      const body = await readBody(req);
      let u = String(body.url || "").trim();
      if (!u) return sendJson(res, { ok: false, error: "URL 为空" }, 400);
      if (!/^https?:\/\//i.test(u)) u = "https://" + u;
      const r = await sshRun(`/usr/local/bin/claude-cage-browser.sh open-url ${shellQuote(u)}`, 15000);
      return sendJson(res, { ok: r.ok, output: (r.stdout + "\n" + r.stderr).trim() });
    }
    if (pathname === "/api/browser/stop" && req.method === "POST") {
      resetBrowserTunnel();
      const r = await sshRun("/usr/local/bin/claude-cage-browser.sh stop", 10000);
      return sendJson(res, { ok: r.ok });
    }
    if (pathname === "/api/browser/paste" && req.method === "POST") {
      const body = await readBody(req);
      // A paste belongs to one live, preflight-approved screen. A stale window must not type into a new one.
      const screen = browserInputScreens.get(body.screen);
      if (!screen || screen.ws.readyState !== 1 || screen.proc !== browserTunnelProc || !screen.proc) {
        return sendJson(res, { ok: false, error: "浏览器画面未连接，请刷新 Cage 后重连" }, 409);
      }
      if (typeof body.text !== 'string' || !body.text || body.text.includes('\0') || Buffer.byteLength(body.text) > 65536) {
        return sendJson(res, { ok: false, error: "每次最多可粘贴 64 KiB 文本" }, 400);
      }
      const ok = await screen.proc.browserInput.paste(body.text, body.submit === true);
      return sendJson(res, { ok });
    }

    // Dedicated 1:1 HiDPI Claude Desktop (Claude Cage Xvnc :20 architecture)
    if (pathname === "/api/claude-desktop/start" && req.method === "POST") {
      if (!(await isVmRunning())) return sendJson(res, { ok: false, error: "虚拟机未开机，请先点击「静默开机」" }, 400);
      if (CONN_MODE === "vps" && loadLiveMounts().length > 0) {
        ensureLiveWinMount({ reuse: true }).catch(() => {});
      }
      const body = await readBody(req);
      const w = Math.max(640, Math.min(3840, Math.floor(Number(body.width) || 1920)));
      const h = Math.max(480, Math.min(2400, Math.floor(Number(body.height) || 1080)));
      const dpr = Math.max(1, Math.min(3, Number(body.dpr) || 1.5));
      // Single-client compliance: refuse without killing if Collab is active; otherwise close tracked PTY sessions first
      if (CONN_MODE === "vps") {
        const seatChk = await sshRun("test -x /usr/local/libexec/claude-cage-seat && /usr/local/libexec/claude-cage-seat status || echo '{}'", 6000);
        if (seatChk.ok && /"collabBusy"\s*:\s*true/.test(seatChk.stdout)) {
          return sendJson(res, { ok: false, error: "Cage Collab 正在执行协同任务，请等待本轮完成后再打开 Claude Desktop" }, 409);
        }
      }
      for (const [sid, s] of [...sessions.entries()]) if (s.agent === "claude") killSession(sid);
      const r = await sshRun(`/usr/local/bin/claude-cage-desktop.sh start ${w} ${h} ${dpr}`, 40000);
      invalidateStatus();
      return sendJson(res, { ok: r.ok, alreadyRunning: r.ok && r.stdout.includes("ALREADY_RUNNING"), output: r.stdout.trim(), error: r.ok ? "" : (r.stderr.trim() || "未收到完整的桌面启动结果，请刷新状态后重试") });
    }
    if (pathname === "/api/claude-desktop/resize" && req.method === "POST") {
      const body = await readBody(req);
      const w = Math.max(640, Math.min(3840, Math.floor(Number(body.width) || 1920)));
      const h = Math.max(480, Math.min(2400, Math.floor(Number(body.height) || 1080)));
      const r = await sshRun(`/usr/local/bin/claude-cage-desktop.sh resize ${w} ${h}`, 8000);
      return sendJson(res, { ok: r.ok, output: r.stdout.trim() });
    }
    if (pathname === "/api/claude-desktop/stop" && req.method === "POST") {
      resetVncTunnel();
      const r = await sshRun("/usr/local/bin/claude-cage-desktop.sh stop", 10000);
      invalidateStatus();
      return sendJson(res, { ok: r.ok });
    }
    if (pathname === "/api/claude-desktop/paste" && req.method === "POST") {
      const body = await readBody(req);
      const text = String(body.text || "");
      if (!text || text.includes("\0") || Buffer.byteLength(text, "utf8") > 65536) {
        return sendJson(res, { ok: false, error: "粘贴内容为空或超过 64 KiB 限制" }, 400);
      }
      const b64 = Buffer.from(text, "utf8").toString("base64");
      const enterCmd = body.submit ? " && sleep 0.12 && DISPLAY=:20 xdotool key Return" : "";
      const cmd = `pgrep -u dev -x claude-desktop >/dev/null 2>&1 && echo ${shellQuote(b64)} | base64 -d | DISPLAY=:20 xclip -selection clipboard -i >/dev/null 2>&1 && sleep 0.08 && DISPLAY=:20 xdotool key ctrl+v${enterCmd}`;
      const r = await sshRun(cmd, 8000);
      return sendJson(res, { ok: r.ok, error: r.ok ? "" : "Claude Desktop 未运行或剪贴板送达失败" });
    }

    // Status & VM Power & Snapshots & Hardware
    if (pathname === "/api/status" && req.method === "GET") {
      const st = await collectStatus(urlObj.searchParams.get("refresh") === "1");
      return sendJson(res, { ...st, connectionMode: CONN_MODE, hostIp: VM_IP, sshPort: SSH_PORT });
    }
    if (pathname === "/api/vm/start" && req.method === "POST") {
      if (CONN_MODE === "vps") {
        invalidateStatus();
        return sendJson(res, { ok: true, message: "当前为远程 VPS 模式，云端主机已在线，不会启动本地虚拟机。" });
      }
      const r = await execAsync(VMRUN_EXE, ["-T", "ws", "start", VMX_PATH, "nogui"], 60000);
      invalidateStatus(); bridgeEnsured = false;
      return sendJson(res, { ok: r.ok, message: r.stdout || r.stderr });
    }
    if (pathname === "/api/vm/stop" && req.method === "POST") {
      if (CONN_MODE === "vps") {
        for (const id of [...sessions.keys()]) killSession(id);
        await sshRun("/usr/local/bin/claude-cage-desktop.sh stop >/dev/null 2>&1 || true; /usr/local/bin/claude-cage-browser.sh stop >/dev/null 2>&1 || true", 8000);
        invalidateStatus();
        return sendJson(res, { ok: true, message: "远程 VPS 模式不会关闭云服务器，已安全停止云端桌面与浏览器进程。" });
      }
      for (const id of [...sessions.keys()]) killSession(id);
      const r = await execAsync(VMRUN_EXE, ["-T", "ws", "stop", VMX_PATH, "soft"], 60000);
      invalidateStatus(); bridgeEnsured = false;
      return sendJson(res, { ok: r.ok, message: r.stdout || r.stderr });
    }
    if (pathname === "/api/vm/vmware" && req.method === "POST") {
      if (CONN_MODE === "vps") {
        return sendJson(res, { ok: false, error: "当前为远程 VPS 模式，已禁用本地 VMware 窗口拉起。" }, 400);
      }
      launchViaShell(VMX_PATH);
      return sendJson(res, { ok: true });
    }
    if (pathname === "/api/vm/stop-desktop" && req.method === "POST") {
      await sshRun("pkill -TERM -u dev -x claude-desktop 2>/dev/null || true; pkill -TERM -u dev -x cowork-linux-he 2>/dev/null || true", 8000);
      invalidateStatus();
      return sendJson(res, { ok: true });
    }
    // On-Demand Local Isolated VM Gate (strictly targets 独立配置 only, never affects other VMs or Windows host proxy)
    if (pathname === "/api/local-vm/status" && req.method === "GET") {
      const [running, proxyCheck] = await Promise.all([isLocalVmRunning(), readWinProxyCleanStatus()]);
      const traces = inspectLocalVmTraces();
      return sendJson(res, {
        running,
        vmxPath: VMX_PATH,
        localVmIp: LOCAL_VM_IP,
        startedBySession: localVmStartedBySession,
        vpsClaudeRunning: CONN_MODE === "vps" ? Boolean(cachedStatus?.claudeDesktopRunning) : false,
        winProxyClean: proxyCheck.winProxyClean,
        traces,
        job: localVmJob
      });
    }
    if (pathname === "/api/local-vm/safe-open" && req.method === "POST") {
      const body = await readBody(req);
      if (localVmJob.busy) {
        return sendJson(res, { ok: false, error: "本地 VM 正在执行开关机操作，请稍候…", job: localVmJob }, 409);
      }
      const stopVpsDesktop = body.stopVpsDesktop !== false;
      const openVmwareGui = body.openVmwareGui !== false;
      const curJob = {
        busy: true,
        action: "open",
        startedAt: new Date().toISOString(),
        finishedAt: null,
        ok: null,
        error: "",
        verify: null,
        cleanup: null,
        steps: []
      };
      localVmJob = curJob;
      const ctx = { didAttemptBoot: false };
      try {
        const verify = await safeOpenLocalVmInternal({ stopVpsDesktop, openVmwareGui }, ctx);
        curJob.ok = true;
        curJob.verify = verify;
        curJob.finishedAt = new Date().toISOString();
        return sendJson(res, { ok: true, verify, job: curJob });
      } catch (err) {
        let errMsg = String(err?.message || err);
        let cleanup = null;
        if (ctx.didAttemptBoot) {
          pushLocalVmStep("fail-closed", "err", `${errMsg} — 正在自动熔断关机并清理本地痕迹…`);
          try {
            const stopRes = await safeStopLocalVmInternal(true);
            cleanup = stopRes.cleanup || null;
            if (!stopRes.ok) {
              errMsg += `（警告：自动熔断关机未确认完成：${stopRes.error || "未知错误"}）`;
            }
          } catch (stopErr) {
            errMsg += `（警告：自动熔断关机异常：${String(stopErr?.message || stopErr)}）`;
          }
        } else {
          if (ctx.vpsLocalVmLocked && CONN_MODE === "vps") {
            try { await sshRun("test -x /usr/local/libexec/claude-cage-seat && /usr/local/libexec/claude-cage-seat local-vm-leave >/dev/null 2>&1 || true", 6000); } catch {}
          }
          pushLocalVmStep("precheck", "err", errMsg);
        }
        curJob.ok = false;
        curJob.error = errMsg;
        curJob.cleanup = cleanup;
        curJob.finishedAt = new Date().toISOString();
        return sendJson(res, { ok: false, error: errMsg, cleanup, job: curJob }, 400);
      } finally {
        if (localVmJob === curJob) curJob.busy = false;
      }
    }
    if (pathname === "/api/local-vm/safe-close" && req.method === "POST") {
      if (localVmJob.busy) {
        return sendJson(res, { ok: false, error: "本地 VM 正在执行操作，请稍候…", job: localVmJob }, 409);
      }
      const curJob = {
        busy: true,
        action: "close",
        startedAt: new Date().toISOString(),
        finishedAt: null,
        ok: null,
        error: "",
        verify: null,
        cleanup: null,
        steps: []
      };
      localVmJob = curJob;
      try {
        const r = await safeStopLocalVmInternal(true);
        curJob.ok = r.ok;
        curJob.error = r.error || "";
        curJob.cleanup = r.cleanup || null;
        curJob.finishedAt = new Date().toISOString();
        return sendJson(res, { ok: r.ok, error: r.error || "", cleanup: r.cleanup, job: curJob });
      } finally {
        if (localVmJob === curJob) curJob.busy = false;
      }
    }
    if (pathname === "/api/local-vm/clean-traces" && req.method === "POST") {
      if (localVmJob.busy) {
        return sendJson(res, { ok: false, error: "本地 VM 正在执行操作，请稍候…" }, 409);
      }
      const curJob = {
        ...localVmJob,
        busy: true,
        action: "clean"
      };
      localVmJob = curJob;
      try {
        const cleanup = await cleanLocalVmTraces();
        curJob.cleanup = cleanup;
        return sendJson(res, { ok: true, cleanup });
      } finally {
        if (localVmJob === curJob) curJob.busy = false;
      }
    }

    if (pathname === "/api/vm/snapshot" && req.method === "POST") {
      if (CONN_MODE === "vps") return sendJson(res, { ok: false, error: "远程 VPS 模式不支持本地 VMware 快照" }, 400);
      const body = await readBody(req);
      const name = (body.name || `snap-${new Date().toISOString().slice(0, 16).replace(/[-:T]/g, "")}`).replace(/[^A-Za-z0-9_.-]/g, "-");
      const r = await execAsync(VMRUN_EXE, ["-T", "ws", "snapshot", VMX_PATH, name], 60000);
      invalidateStatus();
      return sendJson(res, { ok: r.ok, name, error: r.stderr });
    }
    if (pathname === "/api/vm/revert" && req.method === "POST") {
      if (CONN_MODE === "vps") return sendJson(res, { ok: false, error: "远程 VPS 模式不支持本地 VMware 快照回滚" }, 400);
      const body = await readBody(req);
      if (!body.name) return sendJson(res, { ok: false, error: "缺少快照名" }, 400);
      for (const id of [...sessions.keys()]) killSession(id);
      const r = await execAsync(VMRUN_EXE, ["-T", "ws", "revertToSnapshot", VMX_PATH, body.name], 60000);
      invalidateStatus(); bridgeEnsured = false;
      return sendJson(res, { ok: r.ok, error: r.stderr });
    }
    if (pathname === "/api/vm/hardware" && req.method === "POST") {
      if (CONN_MODE === "vps") return sendJson(res, { ok: false, error: "远程 VPS 模式不支持修改云主机硬件参数" }, 400);
      if (await isVmRunning()) return sendJson(res, { ok: false, error: "修改 CPU / 内存 / MAC 前请先安全关机" }, 400);
      const body = await readBody(req);
      const cpus = Math.max(1, Math.min(16, parseInt(body.cpus || "4", 10)));
      const memMB = Math.max(2048, Math.min(24576, parseInt(body.memMB || "8192", 10)));
      const mac = String(body.mac || "").trim().toLowerCase();
      if (!/^([0-9a-f]{2}:){5}[0-9a-f]{2}$/.test(mac)) return sendJson(res, { ok: false, error: "静态 MAC 格式无效" }, 400);
      saveVmxValues({
        displayName: String(body.displayName || "Claude-Debian13").trim(),
        numvcpus: String(cpus),
        "cpuid.coresPerSocket": String(cpus % 2 === 0 ? 2 : 1),
        memsize: String(memMB),
        "ethernet0.address": mac
      });
      invalidateStatus();
      return sendJson(res, { ok: true });
    }

    // Proxy & Chained Static Landing Config
    if (pathname === "/api/proxy" && req.method === "GET") {
      return sendJson(res, { connectionMode: CONN_MODE, localOnly: CONN_MODE === "vps", ...readNodeEnv() });
    }
    if (pathname === "/api/proxy/apply" && req.method === "POST") {
      const body = await readBody(req);
      saveNodeEnv(body);
      if (CONN_MODE === "vps") {
        return sendJson(res, { ok: true, savedOnly: true, output: "已保存到本地 node.env（当前为远端 VPS 双轨模式，已保护云端 nftables 不被覆盖；下次点击「本地隔离 VM」开机时将自动应用此指定出口配置）。" });
      }
      if (!(await isVmRunning())) {
        return sendJson(res, { ok: true, savedOnly: true, output: "已保存到本地 node.env（虚拟机当前关机，开机后再点「应用到虚拟机」即可生效）。" });
      }
      const scpFiles = [NODE_ENV_PATH, APPLY_SH_PATH];
      if (fs.existsSync(CUSTOM_OUTBOUND_PATH)) scpFiles.push(CUSTOM_OUTBOUND_PATH);
      const scpArgs = [
        ...(SSH_KEY && fs.existsSync(SSH_KEY) ? ["-i", SSH_KEY] : []),
        "-P", String(SSH_PORT || 22),
        "-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=yes",
        ...scpFiles,
        `${VM_USER}@${VM_IP}:~/claude-vm/`
      ];
      await execAsync("scp", scpArgs, 20000);
      const r = await sshRun("cd ~/claude-vm && sed -i 's/\\r$//' 02-apply-node.sh node.env && chmod +x 02-apply-node.sh && sudo bash 02-apply-node.sh && /usr/local/bin/claude-env-check.sh", 60000);
      invalidateStatus();
      return sendJson(res, { ok: r.ok, output: (r.stdout + "\n" + r.stderr).trim() });
    }

    // Diagnostics
    if (pathname === "/api/diagnostics/run" && req.method === "POST") {
      if (!(await isVmRunning())) return sendJson(res, { ok: false, output: "本地虚拟机当前处于关机状态，请先开机再运行诊断。" });
      const r = await sshRun("/usr/local/bin/claude-env-check.sh", 45000);
      invalidateStatus();
      const out = [r.stdout, r.stderr].filter(Boolean).join("\n").trim() || (CONN_MODE === "vps" ? "无法连接到云端 VPS 执行诊断" : "诊断执行失败");
      return sendJson(res, { ok: r.ok, output: out });
    }

    // Storage / Shared Folders
    if (pathname === "/api/storage" && req.method === "GET") {
      if (CONN_MODE === "vps") {
        return sendJson(res, { connectionMode: "vps", drives: [], sharedFolders: [], vmRunning: true });
      }
      const [drives, running] = await Promise.all([getWindowsDrives(), isVmRunning()]);
      return sendJson(res, { connectionMode: "vmware", drives, sharedFolders: readSharedFoldersFromVmx(), vmRunning: running });
    }
    if (pathname === "/api/storage/add" && req.method === "POST") {
      if (CONN_MODE === "vps") return sendJson(res, { ok: false, error: "远程 VPS 模式请使用上方「双向项目同步」，不支持本地 VMware HGFS 挂载" }, 400);
      const body = await readBody(req);
      const hostPath = String(body.hostPath || "").trim();
      const name = String(body.name || "").trim();
      const readOnly = !!body.readOnly;
      if (!hostPath || !fs.existsSync(hostPath)) return sendJson(res, { ok: false, error: "宿主机路径不存在" }, 400);
      if (!/^[A-Za-z0-9_-]{1,32}$/.test(name)) return sendJson(res, { ok: false, error: "挂载名仅支持字母、数字、下划线或短横线" }, 400);
      const folders = readSharedFoldersFromVmx();
      if (folders.some((f) => f.name.toLowerCase() === name.toLowerCase())) {
        return sendJson(res, { ok: false, error: `已存在同名挂载 ${name}` }, 400);
      }
      if (await isVmRunning()) {
        await execAsync(VMRUN_EXE, ["-T", "ws", "enableSharedFolders", VMX_PATH], 10000);
        await execAsync(VMRUN_EXE, ["-T", "ws", "addSharedFolder", VMX_PATH, name, hostPath], 10000);
        await execAsync(VMRUN_EXE, ["-T", "ws", "setSharedFolderState", VMX_PATH, name, hostPath, readOnly ? "readonly" : "writable"], 10000);
        await sshRun("sudo systemctl restart mnt-hgfs.service 2>/dev/null || true", 10000);
      } else {
        folders.push({ name, hostPath, readOnly });
        writeSharedFoldersToVmx(folders);
      }
      invalidateStatus();
      return sendJson(res, { ok: true, sharedFolders: readSharedFoldersFromVmx() });
    }
    if (pathname === "/api/storage/remove" && req.method === "POST") {
      if (CONN_MODE === "vps") return sendJson(res, { ok: false, error: "远程 VPS 模式不支持本地 VMware HGFS 卸载" }, 400);
      const body = await readBody(req);
      const name = String(body.name || "").trim();
      if (await isVmRunning()) {
        await execAsync(VMRUN_EXE, ["-T", "ws", "removeSharedFolder", VMX_PATH, name], 10000);
      } else {
        const next = readSharedFoldersFromVmx().filter((f) => f.name !== name);
        writeSharedFoldersToVmx(next);
      }
      invalidateStatus();
      return sendJson(res, { ok: true, sharedFolders: readSharedFoldersFromVmx() });
    }
    if (pathname === "/api/storage/remount" && req.method === "POST") {
      if (CONN_MODE === "vps") return sendJson(res, { ok: false, error: "远程 VPS 模式无需 HGFS 重挂" }, 400);
      await ensureHgfsMounted(true);
      invalidateStatus();
      return sendJson(res, { ok: true });
    }

    // Projects & Files & Git
    if (pathname === "/api/projects" && req.method === "GET") {
      return sendJson(res, { projects: buildEnrichedProjects() });
    }
    if (pathname === "/api/projects" && req.method === "POST") {
      const body = await readBody(req);
      const rawP = stripSurroundingQuotes(body.path || "");
      if (isWindowsPath(rawP)) {
        const r = await resolveAndEnsureLocalWorkspace({
          localPath: rawP,
          name: body.name || "",
          readOnly: Boolean(body.readOnly)
        });
        return sendJson(res, r, r.ok ? 200 : 400);
      }
      if (!rawP.startsWith("/")) return sendJson(res, { ok: false, error: "请输入本机 Windows 路径（如 E:\\项目）或远端 Linux 路径（以 / 开头）" }, 400);
      if (!projects.some((x) => x.path === rawP)) {
        const name = String(body.name || path.posix.basename(rawP) || rawP);
        projects.push({ id: `p_${Date.now()}`, name, path: rawP, pinned: false });
        saveProjects();
      }
      return sendJson(res, { ok: true, remotePath: rawP, projects: buildEnrichedProjects() });
    }
    if (pathname.startsWith("/api/projects/") && req.method === "DELETE") {
      const id = pathname.split("/").pop();
      projects = projects.filter((x) => x.id !== id);
      saveProjects();
      return sendJson(res, { ok: true, projects });
    }

    if (pathname === "/api/files" && req.method === "GET") {
      const dir = urlObj.searchParams.get("dir") || "/home/dev";
      if (CONN_MODE === "vps" && dir.startsWith("/mnt/hgfs")) {
        return sendJson(res, { dir, entries: [], gitBranch: "", gitStatus: [], error: "远程 VPS 模式无本地 HGFS 挂载盘，请浏览 /home/dev/projects 或在「项目双向同步」中推送项目" });
      }
      if (dir.startsWith("/mnt/hgfs")) await ensureHgfsMounted(false);
      // Fast-path for live-mounted Windows directories: instant NTFS read (0ms FUSE lag after create/rename/delete)
      const localListing = workspaceFs.listMountedDir(dir);
      if (localListing) return sendJson(res, localListing);
      const listing = await fileChannel.read("list", dir);
      const meta = resolveRemoteToLocalMeta(dir, loadLiveMounts());
      return sendJson(res, meta ? { ...listing, ...meta } : { ...listing, isLocalMount: false, readOnly: false });
    }

    if (pathname === "/api/file" && req.method === "GET") {
      const target = urlObj.searchParams.get("path") || "";
      const localFile = workspaceFs.readMountedFile(target);
      if (localFile) return sendJson(res, localFile);
      const remoteFile = await fileChannel.read("file", target);
      return sendJson(res, { ...remoteFile, isLocalMount: false, readOnly: false });
    }

    // ---------- Direct Workspace Folder & File Operations (Local NTFS fast-path + VPS SSH) ----------
    if (pathname === "/api/fs/mkdir" && req.method === "POST") {
      const body = await readBody(req);
      const r = await workspaceFs.mkdir({ dir: body.dir, name: body.name });
      return sendJson(res, r, r.ok ? 200 : 400);
    }
    if (pathname === "/api/fs/write" && req.method === "POST") {
      const body = await readBody(req, 2.5 * 1024 * 1024);
      const r = await workspaceFs.writeFile({
        targetPath: body.path,
        dir: body.dir,
        name: body.name,
        content: body.content,
        createOnly: Boolean(body.createOnly),
      });
      return sendJson(res, r, r.ok ? 200 : 400);
    }
    if (pathname === "/api/fs/rename" && req.method === "POST") {
      const body = await readBody(req);
      const r = await workspaceFs.renameEntry({ targetPath: body.path, newName: body.newName });
      return sendJson(res, r, r.ok ? 200 : 400);
    }
    if (pathname === "/api/fs/copy" && req.method === "POST") {
      const body = await readBody(req);
      const r = await workspaceFs.copyOrMoveEntry({
        sourcePath: body.sourcePath,
        destDir: body.destDir,
        mode: body.mode === "move" ? "move" : "copy",
      });
      return sendJson(res, r, r.ok ? 200 : 400);
    }
    if (pathname === "/api/fs/delete" && req.method === "POST") {
      const body = await readBody(req);
      const r = await workspaceFs.deleteEntry({ targetPath: body.path, permanent: Boolean(body.permanent) });
      return sendJson(res, r, r.ok ? 200 : 400);
    }
    if (pathname === "/api/fs/open-local" && req.method === "POST") {
      const body = await readBody(req);
      const r = workspaceFs.openLocalOnHost({ targetPath: body.path, reveal: Boolean(body.reveal) });
      return sendJson(res, r, r.ok ? 200 : 400);
    }
    if (pathname === "/api/fs/upload" && req.method === "POST") {
      const dir = urlObj.searchParams.get("dir") || "";
      const name = urlObj.searchParams.get("name") || "";
      const expectedSha256 = req.headers['x-cage-sha256'];
      if (!/^[a-f0-9]{64}$/.test(expectedSha256)) return sendJson(res,{ok:false,error:'缺少 SHA-256'},400);
      const raw = await readRawBody(req, 25 * 1024 * 1024);
      if (!raw.ok) return sendJson(res, { ok: false, error: raw.error || "上传读取失败" }, 413);
      const r = await workspaceFs.uploadBuffer({ dir, name, buffer: raw.buffer, expectedSha256 });
      if (r.ok && r.sha256 !== expectedSha256) return sendJson(res,{ok:false,unknown:true,error:'摘要不一致，请复查'},409);
      return sendJson(res, r, r.ok ? 200 : 400);
    }
    if (pathname === "/api/fs/download" && req.method === "GET") {
      const target = urlObj.searchParams.get("path") || "";
      const inline = urlObj.searchParams.get("inline") === "1";
      const v = validateRemoteWorkspacePath(target, { allowRoot: false });
      if (!v.ok) return sendJson(res, { ok: false, error: v.error }, 400);
      const fname = path.posix.basename(v.remotePath);
      const ext = path.extname(fname).toLowerCase();
      const SAFE_INLINE_IMG = { ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp", ".svg": "image/svg+xml" };
      const contentType = inline && SAFE_INLINE_IMG[ext] ? SAFE_INLINE_IMG[ext] : "application/octet-stream";
      const disp = inline && SAFE_INLINE_IMG[ext]
        ? "inline"
        : `attachment; filename*=UTF-8''${encodeURIComponent(fname)}`;
      const headers = {
        "Content-Type": contentType,
        "Content-Disposition": disp,
        "X-Content-Type-Options": "nosniff",
        "Cache-Control": "no-store",
      };
      if (ext === ".svg") headers["Content-Security-Policy"] = "default-src 'none'; sandbox";

      const m = resolveMountedWindowsPath(v.remotePath, loadLiveMounts(), { requireExisting: true, requireWritable: false, allowMountRoot: false });
      if (m.ok && m.isMount) {
        if (m.isDir) return sendJson(res, { ok: false, error: "不能直接下载文件夹" }, 400);
        try {
          const st = fs.statSync(m.localPath);
          res.writeHead(200, { ...headers, "Content-Length": String(st.size) });
          return fs.createReadStream(m.localPath).pipe(res);
        } catch (err) {
          return sendJson(res, { ok: false, error: String(err?.message || err) }, 404);
        }
      }
      const r = await sshPipeReadFile(v.remotePath, 25000, 25 * 1024 * 1024);
      if (!r.ok || !r.buffer) return sendJson(res, { ok: false, error: r.error || "读取文件失败" }, 404);
      res.writeHead(200, { ...headers, "Content-Length": String(r.buffer.length) });
      return res.end(r.buffer);
    }

    if (pathname === "/api/diff" && req.method === "GET") {
      const dir = urlObj.searchParams.get("dir") || "/home/dev";
      const r = await sshRun(`git -C ${shellQuote(dir)} diff --no-color | head -c 131072`, 10000);
      return sendJson(res, { diff: r.stdout || "" });
    }

    // ---------- Orca-Style CLI Session Memory & Structured Transcript APIs ----------
    if (pathname === "/api/cli/trust-dir" && req.method === "POST") {
      const body = await readBody(req);
      const cwd = String(body.cwd || "/home/dev").trim();
      const r = await trustClaudeWorkspaceDir(cwd);
      return sendJson(res, r, r.ok ? 200 : 400);
    }

    if (pathname === "/api/cli/sessions" && req.method === "GET") {
      const py = `
import os, glob, json, re
cfg_dir = os.environ.get("CLAUDE_CONFIG_DIR") or "/home/dev/.claude"
base = os.path.join(cfg_dir, "projects")
out = []
NOISE_RE = re.compile(r"<(?:local-command-caveat|system-reminder|command-message|command-name|command-args|local-command-stdout|local-command-stderr|bash-stdout|bash-stderr|task-notification|ide_opened_file|ide_selection)\\b[^>]*>[\\s\\S]*?</(?:local-command-caveat|system-reminder|command-message|command-name|command-args|local-command-stdout|local-command-stderr|bash-stdout|bash-stderr|task-notification|ide_opened_file|ide_selection)>", re.I)
BASH_IN_RE = re.compile(r"<bash-input>([\\s\\S]*?)</bash-input>", re.I)
def clean_txt(s):
    s = BASH_IN_RE.sub(lambda m: "!" + (m.group(1) or "").strip(), s or "")
    s = NOISE_RE.sub("", s).strip()
    if not s: return ""
    return " ".join(s.split())
if os.path.isdir(base):
    for fp in sorted(glob.glob(os.path.join(base, "*", "*.jsonl")), key=lambda p: os.path.getmtime(p), reverse=True)[:100]:
        sid = os.path.splitext(os.path.basename(fp))[0]
        proj_dir = os.path.basename(os.path.dirname(fp))
        cwd = ""; title = ""; custom_title = ""; ai_title = ""; summary = ""; last_preview = ""; model = ""; cnt = 0; tools = 0
        try:
            with open(fp, "r", encoding="utf-8", errors="ignore") as f:
                for line in f:
                    try: obj = json.loads(line)
                    except Exception: continue
                    if not cwd and obj.get("cwd"): cwd = obj["cwd"]
                    t = obj.get("type")
                    if t == "custom-title" and obj.get("customTitle"):
                        custom_title = str(obj["customTitle"]).strip()
                    elif t == "ai-title" and obj.get("aiTitle"):
                        ai_title = str(obj["aiTitle"]).strip()
                    elif t == "summary" and obj.get("summary"):
                        summary = str(obj["summary"]).strip()
                    elif t == "user":
                        if obj.get("isMeta"): continue
                        c = (obj.get("message") or {}).get("content", "")
                        txt = ""
                        if isinstance(c, str):
                            txt = clean_txt(c)
                        elif isinstance(c, list):
                            for b in c:
                                if isinstance(b, dict) and b.get("type") == "text":
                                    cand = clean_txt(b.get("text", ""))
                                    if cand: txt = cand; break
                        if txt:
                            cnt += 1
                            if not title: title = txt
                    elif t == "assistant":
                        msg = obj.get("message") or {}
                        m_val = str(msg.get("model") or "")
                        if m_val and m_val != "<synthetic>": model = m_val
                        c = msg.get("content", [])
                        if isinstance(c, list):
                            for b in c:
                                if not isinstance(b, dict): continue
                                bt = b.get("type")
                                if bt == "text":
                                    tt = (b.get("text") or "").strip()
                                    if tt:
                                        cnt += 1
                                        last_preview = " ".join(tt.split())[:120]
                                elif bt == "tool_use":
                                    tools += 1
        except Exception: continue
        if cnt > 0 or custom_title or ai_title or summary:
            out.append({
                "sessionId": sid,
                "cwd": cwd or "/home/dev",
                "projectKey": proj_dir,
                "title": (custom_title or ai_title or summary or title or sid)[:72],
                "customTitle": custom_title or ai_title,
                "summary": summary,
                "lastPreview": last_preview or summary,
                "model": model,
                "msgCount": cnt,
                "toolCount": tools,
                "sizeBytes": os.path.getsize(fp),
                "mtime": int(os.path.getmtime(fp) * 1000)
            })
print(json.dumps(out))
`;
      const r = await sshRun(`${ACTIVE_ENV_SOURCE_CMD} || true; python3 -c ${shellQuote(py)}`, 14000);
      const rawList = r.ok ? (parseLastJsonLine(r.stdout, []) || []) : [];
      const liveByClaudeId = new Map();
      for (const s of sessions.values()) {
        if (s.agent === "claude" && s.claudeSessionId) liveByClaudeId.set(s.claudeSessionId, s);
      }
      const seen = new Set();
      const merged = rawList.map((item) => {
        seen.add(item.sessionId);
        const m = cliMemory.meta[item.sessionId] || {};
        const live = liveByClaudeId.get(item.sessionId);
        return {
          ...item,
          title: m.alias || item.title,
          alias: m.alias || "",
          pinned: !!m.pinned,
          note: m.note || "",
          isLive: !!(live && live.alive),
          ptySessionId: live ? live.id : ""
        };
      });
      // Include brand-new live Claude sessions before their first JSONL write
      for (const [cid, live] of liveByClaudeId.entries()) {
        if (!seen.has(cid)) {
          const m = cliMemory.meta[cid] || {};
          merged.unshift({
            sessionId: cid,
            cwd: live.cwd || "/home/dev",
            projectKey: encodeClaudeProjectDir(live.cwd || "/home/dev"),
            title: m.alias || live.title || "新 Claude 会话",
            alias: m.alias || "",
            lastPreview: "会话已就绪，等待输入…",
            model: "",
            msgCount: 0,
            toolCount: 0,
            mtime: live.createdAt,
            pinned: !!m.pinned,
            note: m.note || "",
            isLive: !!live.alive,
            ptySessionId: live.id
          });
        }
      }
      merged.sort((a, b) => (Number(b.pinned) - Number(a.pinned)) || (Number(b.isLive) - Number(a.isLive)) || (b.mtime - a.mtime));
      return sendJson(res, {
        sessions: merged,
        lastSessionId: cliMemory.lastSessionId || "",
        lastMode: cliMemory.lastMode || "chat"
      });
    }

    if (pathname === "/api/cli/sessions/export" && req.method === "GET") {
      const sid = String(urlObj.searchParams.get("sessionId") || "").trim();
      if (!/^[0-9a-fA-F-]{8,64}$/.test(sid)) return sendJson(res, { ok: false, error: "无效会话 ID" }, 400);
      const py = `
import os, glob, json, sys, re
sid = sys.argv[1]
cfg_dir = os.environ.get("CLAUDE_CONFIG_DIR") or "/home/dev/.claude"
matches = glob.glob(os.path.join(cfg_dir, "projects", "*", sid + ".jsonl"))
if not matches:
    print(json.dumps({"ok": False, "error": "未找到会话记录"}))
    sys.exit(0)
NOISE_RE = re.compile(r"<(?:local-command-caveat|system-reminder|command-message|command-name|command-args|local-command-stdout|local-command-stderr|bash-stdout|bash-stderr|task-notification|ide_opened_file|ide_selection)\\b[^>]*>[\\s\\S]*?</(?:local-command-caveat|system-reminder|command-message|command-name|command-args|local-command-stdout|local-command-stderr|bash-stdout|bash-stderr|task-notification|ide_opened_file|ide_selection)>", re.I)
BASH_IN_RE = re.compile(r"<bash-input>([\\s\\S]*?)</bash-input>", re.I)
def strip_noise(s):
    s = BASH_IN_RE.sub(lambda m: "!" + (m.group(1) or "").strip(), s or "")
    return NOISE_RE.sub("", s).strip()
cwd = ""; title = ""; model = ""; turns = []
with open(matches[0], "r", encoding="utf-8", errors="ignore") as f:
    for raw in f:
        try: obj = json.loads(raw)
        except Exception: continue
        if not cwd and obj.get("cwd"): cwd = obj["cwd"]
        t = obj.get("type")
        if t == "custom-title" and obj.get("customTitle"): title = str(obj["customTitle"]).strip()
        elif t == "ai-title" and obj.get("aiTitle") and not title: title = str(obj["aiTitle"]).strip()
        elif t == "user" and not obj.get("isMeta"):
            c = (obj.get("message") or {}).get("content", "")
            parts = []
            if isinstance(c, str):
                s = strip_noise(c)
                if s: parts.append(s)
            elif isinstance(c, list):
                for b in c:
                    if isinstance(b, dict) and b.get("type") == "text":
                        s = strip_noise(b.get("text", ""))
                        if s: parts.append(s)
            if parts:
                turns.append(("User", "\\n\\n".join(parts)))
                if not title: title = parts[0].splitlines()[0][:64]
        elif t == "assistant":
            msg = obj.get("message") or {}
            if msg.get("model"): model = str(msg["model"])
            parts = []
            for b in (msg.get("content") or []):
                if not isinstance(b, dict): continue
                if b.get("type") == "text" and (b.get("text") or "").strip():
                    parts.append(b["text"].strip())
                elif b.get("type") == "tool_use":
                    parts.append(f"> 🔧 Tool: \`{b.get('name', 'Tool')}\`")
            if parts:
                turns.append(("Claude", "\\n\\n".join(parts)))
md = [f"# {title or sid}", "", f"- Session ID: \`{sid}\`", f"- Working Dir: \`{cwd or '/home/dev'}\`", f"- Model: \`{model or 'default'}\`", "", "---", ""]
for role, body in turns:
    md.append(f"## {role}")
    md.append("")
    md.append(body)
    md.append("")
print(json.dumps({"ok": True, "title": title or sid, "markdown": "\\n".join(md)}))
`;
      const r = await sshRun(`${ACTIVE_ENV_SOURCE_CMD} || true; python3 -c ${shellQuote(py)} ${shellQuote(sid)}`, 12000);
      if (!r.ok) return sendJson(res, { ok: false, error: "导出失败" }, 500);
      const parsed = parseLastJsonLine(r.stdout, { ok: false, error: "导出解析失败" });
      const m = cliMemory.meta[sid] || {};
      if (parsed.ok && m.alias) parsed.title = m.alias;
      return sendJson(res, parsed, parsed.ok ? 200 : 404);
    }

    if (pathname === "/api/cli/sessions/meta" && req.method === "POST") {
      const body = await readBody(req);
      if (body.lastMode && ["chat", "split", "terminal"].includes(body.lastMode)) {
        cliMemory.lastMode = body.lastMode;
      }
      if (typeof body.lastSessionId === "string" && body.lastSessionId) {
        cliMemory.lastSessionId = body.lastSessionId;
      }
      if (body.sessionId) {
        const sid = String(body.sessionId).trim();
        const cur = cliMemory.meta[sid] || {};
        if (typeof body.alias === "string") cur.alias = body.alias.trim();
        if (typeof body.pinned === "boolean") cur.pinned = body.pinned;
        if (typeof body.note === "string") cur.note = body.note;
        cur.updatedAt = Date.now();
        cliMemory.meta[sid] = cur;
        for (const s of sessions.values()) {
          if (s.claudeSessionId === sid && cur.alias) s.title = cur.alias;
        }
      }
      saveCliMemory();
      return sendJson(res, { ok: true, lastMode: cliMemory.lastMode, lastSessionId: cliMemory.lastSessionId });
    }

    if (pathname.startsWith("/api/cli/sessions/") && req.method === "DELETE") {
      const sid = pathname.split("/").pop();
      if (!/^[0-9a-fA-F-]{8,64}$/.test(sid)) return sendJson(res, { ok: false, error: "无效会话 ID" }, 400);
      for (const [ptyId, s] of [...sessions.entries()]) {
        if (s.claudeSessionId === sid) killSession(ptyId);
      }
      await sshRun(`${ACTIVE_ENV_SOURCE_CMD} || true; CFG="\${CLAUDE_CONFIG_DIR:-/home/dev/.claude}"; find -H "$CFG/projects" -maxdepth 2 -name ${shellQuote(sid + ".jsonl")} -delete 2>/dev/null || true`, 8000);
      delete cliMemory.meta[sid];
      if (cliMemory.lastSessionId === sid) cliMemory.lastSessionId = "";
      saveCliMemory();
      return sendJson(res, { ok: true });
    }

    // ---------- Orca-Style Image Attachment Upload & Preview APIs ----------
    if (pathname === "/api/cli/upload-image" && req.method === "GET") {
      const { status = 200, ...result } = imageUploads.lookup(urlObj.searchParams.get("id"));
      return sendJson(res, result, status);
    }
    if (pathname === "/api/cli/upload-image" && req.method === "POST") {
      const ct = String(req.headers["content-type"] || "").toLowerCase();
      let imgBuf = null;
      let rawName = "";
      if (ct.includes("application/json")) {
        const raw = await readRawBody(req, 18 * 1024 * 1024);
        if (!raw.ok) return sendJson(res, { ok: false, error: raw.error }, 413);
        let parsed = {};
        try { parsed = JSON.parse(raw.buffer.toString("utf8")); } catch {}
        const b64 = String(parsed?.dataBase64 || "").replace(/^data:image\/[a-z0-9.+-]+;base64,/i, "").trim();
        if (!b64) return sendJson(res, { ok: false, error: "图片数据为空" }, 400);
        imgBuf = Buffer.from(b64, "base64");
        rawName = String(parsed.name || "paste.png");
      } else {
        const raw = await readRawBody(req, 12 * 1024 * 1024);
        if (!raw.ok) return sendJson(res, { ok: false, error: raw.error }, 413);
        imgBuf = raw.buffer;
        try { rawName = decodeURIComponent(String(req.headers["x-filename"] || "paste.png")); } catch { rawName = "paste.png"; }
      }
      if (!imgBuf || imgBuf.length === 0) return sendJson(res, { ok: false, error: "图片内容为空" }, 400);
      const { status = 200, ...result } = await imageUploads.upload(imgBuf, {
        name: rawName,
        id: req.headers["x-cage-upload-id"],
        allowOriginal: req.headers["x-cage-allow-original"] === "1"
      });
      return sendJson(res, result, status);
    }

    if (pathname === "/api/cli/image" && req.method === "GET") {
      const p = String(urlObj.searchParams.get("path") || "").trim();
      if (!isSafeCageUploadPath(p)) {
        res.writeHead(400);
        return res.end("Invalid image path");
      }
      const r = await sshPipeReadFile(p, 12000);
      if (!r.ok || !r.buffer) {
        res.writeHead(404);
        return res.end("Not found");
      }
      const fmt = detectImageFormat(r.buffer);
      res.writeHead(200, {
        "Content-Type": fmt ? fmt.mime : "application/octet-stream",
        "Cache-Control": "private, max-age=3600"
      });
      return res.end(r.buffer);
    }

    if (pathname === "/api/cli/transcript-image" && req.method === "GET") {
      const sid = String(urlObj.searchParams.get("sessionId") || "").trim();
      const imgIdx = parseInt(urlObj.searchParams.get("imgIdx") || "-1", 10);
      if (!/^[0-9a-fA-F-]{8,64}$/.test(sid) || !Number.isInteger(imgIdx) || imgIdx < 0) {
        res.writeHead(400);
        return res.end("Invalid parameters");
      }
      const py = `
import os, glob, json, sys
sid, target_idx = sys.argv[1], int(sys.argv[2])
cfg_dir = os.environ.get("CLAUDE_CONFIG_DIR") or "/home/dev/.claude"
matches = glob.glob(os.path.join(cfg_dir, "projects", "*", sid + ".jsonl"))
if not matches: sys.exit(2)
idx = 0
with open(matches[0], "r", encoding="utf-8", errors="ignore") as f:
    for raw in f:
        try: obj = json.loads(raw)
        except Exception: continue
        if obj.get("type") != "user" or obj.get("isMeta"): continue
        c = (obj.get("message") or {}).get("content", "")
        if not isinstance(c, list): continue
        for b in c:
            if isinstance(b, dict) and b.get("type") == "image":
                src = b.get("source") or {}
                if src.get("type") == "base64" and src.get("data"):
                    if idx == target_idx:
                        print(json.dumps({"mediaType": src.get("media_type") or "image/png", "data": src["data"]}))
                        sys.exit(0)
                    idx += 1
sys.exit(3)
`;
      const r = await sshRun(`${ACTIVE_ENV_SOURCE_CMD} || true; python3 -c ${shellQuote(py)} ${shellQuote(sid)} ${imgIdx}`, 15000);
      if (!r.ok) { res.writeHead(404); return res.end("Not found"); }
      const parsed = parseLastJsonLine(r.stdout, null);
      if (!parsed || !parsed.data) { res.writeHead(404); return res.end("Not found"); }
      const buf = Buffer.from(parsed.data, "base64");
      const fmt = detectImageFormat(buf);
      res.writeHead(200, {
        "Content-Type": fmt ? fmt.mime : (parsed.mediaType || "image/png"),
        "Cache-Control": "private, max-age=3600"
      });
      return res.end(buf);
    }

    if (pathname === "/api/cli/transcript" && req.method === "GET") {
      const sid = String(urlObj.searchParams.get("sessionId") || "").trim();
      const afterLine = Math.max(0, parseInt(urlObj.searchParams.get("afterLine") || "0", 10) || 0);
      if (!/^[0-9a-fA-F-]{8,64}$/.test(sid)) return sendJson(res, { found: false, events: [], totalLines: 0 });
      const py = `
import os, glob, json, sys, re
sid = sys.argv[1]
after_line = int(sys.argv[2])
cfg_dir = os.environ.get("CLAUDE_CONFIG_DIR") or "/home/dev/.claude"
matches = glob.glob(os.path.join(cfg_dir, "projects", "*", sid + ".jsonl"))
if not matches:
    print(json.dumps({"found": False, "sessionId": sid, "cwd": "", "model": "", "totalLines": 0, "events": []}))
    sys.exit(0)
fp = matches[0]
NOISE_RE = re.compile(r"<(?:local-command-caveat|system-reminder|command-message|command-name|command-args|local-command-stdout|local-command-stderr|bash-stdout|bash-stderr|task-notification|ide_opened_file|ide_selection)\\b[^>]*>[\\s\\S]*?</(?:local-command-caveat|system-reminder|command-message|command-name|command-args|local-command-stdout|local-command-stderr|bash-stdout|bash-stderr|task-notification|ide_opened_file|ide_selection)>", re.I)
BASH_IN_RE = re.compile(r"<bash-input>([\\s\\S]*?)</bash-input>", re.I)
def tool_summary(name, inp):
    if not isinstance(inp, dict): return ""
    for k in ("file_path", "path", "command", "pattern", "query", "url", "description", "prompt"):
        v = inp.get(k)
        if isinstance(v, str) and v.strip():
            return " ".join(v.strip().split())[:100]
    return ""
def extract_result_text(content):
    if isinstance(content, str): return content[:6000]
    if isinstance(content, list):
        parts = []
        for b in content:
            if isinstance(b, dict) and b.get("type") == "text":
                parts.append(str(b.get("text", "")))
        return "\\n".join(parts)[:6000]
    return str(content or "")[:6000]
def strip_noise(txt):
    s = BASH_IN_RE.sub(lambda m: "!" + (m.group(1) or "").strip(), txt or "")
    s = NOISE_RE.sub("", s).strip()
    return s
cwd = ""; model = ""; title = ""; events = []; line_no = 0; img_idx = 0
with open(fp, "r", encoding="utf-8", errors="ignore") as f:
    for raw in f:
        line_no += 1
        try: obj = json.loads(raw)
        except Exception: continue
        if not cwd and obj.get("cwd"): cwd = obj["cwd"]
        t = obj.get("type")
        if t == "assistant":
            m = str((obj.get("message") or {}).get("model") or "")
            if m and m != "<synthetic>": model = m
        if t == "custom-title" and obj.get("customTitle"):
            title = str(obj["customTitle"]).strip()
        elif t == "ai-title" and obj.get("aiTitle") and not title:
            title = str(obj["aiTitle"]).strip()
        if line_no <= after_line:
            if t == "user" and not obj.get("isMeta"):
                c0 = (obj.get("message") or {}).get("content", "")
                if isinstance(c0, list):
                    for b in c0:
                        if isinstance(b, dict) and b.get("type") == "image":
                            src = b.get("source") or {}
                            if src.get("type") == "base64" and src.get("data"):
                                img_idx += 1
            continue
        ts = obj.get("timestamp") or ""
        if t == "custom-title" and obj.get("customTitle"):
            events.append({"kind": "title", "title": str(obj["customTitle"]).strip(), "ts": ts})
        elif t == "user":
            if obj.get("isMeta"): continue
            c = (obj.get("message") or {}).get("content", "")
            if isinstance(c, str):
                txt = strip_noise(c)
                if txt: events.append({"kind": "user", "text": txt, "images": [], "ts": ts})
            elif isinstance(c, list):
                text_parts = []
                user_images = []
                for b in c:
                    if not isinstance(b, dict): continue
                    bt = b.get("type")
                    if bt == "text":
                        tt = strip_noise(b.get("text", ""))
                        if tt: text_parts.append(tt)
                    elif bt == "image":
                        src = b.get("source") or {}
                        if src.get("type") == "base64" and src.get("data"):
                            user_images.append({
                                "url": f"/api/cli/transcript-image?sessionId={sid}&imgIdx={img_idx}",
                                "mediaType": str(src.get("media_type") or "image/png")
                            })
                            img_idx += 1
                    elif bt == "tool_result":
                        events.append({
                            "kind": "tool_result",
                            "toolUseId": str(b.get("tool_use_id") or ""),
                            "content": extract_result_text(b.get("content")),
                            "isError": bool(b.get("is_error")),
                            "ts": ts
                        })
                if text_parts or user_images:
                    events.append({"kind": "user", "text": "\\n\\n".join(text_parts), "images": user_images, "ts": ts})
        elif t == "assistant":
            msg = obj.get("message") or {}
            m_val = str(msg.get("model") or "")
            c = msg.get("content", [])
            if isinstance(c, list):
                for b in c:
                    if not isinstance(b, dict): continue
                    bt = b.get("type")
                    if bt == "thinking":
                        tk = (b.get("thinking") or "").strip()
                        if tk: events.append({"kind": "thinking", "text": tk[:8000], "ts": ts})
                    elif bt == "text":
                        tx = (b.get("text") or "").strip()
                        if m_val == "<synthetic>" and tx == "No response requested.":
                            continue
                        if tx: events.append({"kind": "assistant", "text": tx, "model": ("" if m_val == "<synthetic>" else m_val) or model, "ts": ts})
                    elif bt == "tool_use":
                        inp = b.get("input") or {}
                        name = str(b.get("name") or "Tool")
                        events.append({
                            "kind": "tool_use",
                            "id": str(b.get("id") or ""),
                            "name": name,
                            "summary": tool_summary(name, inp),
                            "input": json.dumps(inp, ensure_ascii=False, indent=2)[:4000],
                            "ts": ts
                        })
print(json.dumps({"found": True, "sessionId": sid, "cwd": cwd, "model": model, "title": title, "totalLines": line_no, "events": events}))
`;
      const r = await sshRun(`${ACTIVE_ENV_SOURCE_CMD} || true; python3 -c ${shellQuote(py)} ${shellQuote(sid)} ${afterLine}`, 12000);
      if (!r.ok) return sendJson(res, { found: false, sessionId: sid, events: [], totalLines: afterLine });
      return sendJson(res, parseLastJsonLine(r.stdout, { found: false, sessionId: sid, events: [], totalLines: afterLine }));
    }

    if (pathname === "/api/cli/memory" && req.method === "GET") {
      const cwd = urlObj.searchParams.get("cwd") || "/home/dev";
      const encodedHint = encodeClaudeProjectDir(cwd);
      const py = `
import os, glob, json, sys, re
cwd = sys.argv[1].rstrip("/") or "/"
encoded_hint = sys.argv[2]
def read_f(p):
    if p and os.path.isfile(p):
        try:
            with open(p, "r", encoding="utf-8", errors="replace") as f:
                return f.read(131072)
        except Exception: pass
    return ""
def parse_fm(src):
    lines = len(src.splitlines()) if src else 0
    meta = {"name": "", "description": "", "type": "", "paths": ""}
    m = re.match(r"^---\\r?\\n([\\s\\S]*?)\\r?\\n---(?:\\r?\\n|$)", src or "")
    if m:
        for row in m.group(1).splitlines():
            kv = re.match(r"^\\s*([a-zA-Z0-9_-]+)\\s*:\\s*(.*)$", row)
            if kv:
                k = kv.group(1).lower()
                if k in meta:
                    meta[k] = kv.group(2).strip().strip('"').strip("'")
    return meta, lines, len(src or "")

cfg_dir = os.environ.get("CLAUDE_CONFIG_DIR") or "/home/dev/.claude"
shared_hist = os.environ.get("CLAUDE_CAGE_SHARED_HISTORY", "1") != "0"
mem_root = "/home/dev/.claude" if shared_hist else cfg_dir
global_path = os.path.join(mem_root, "CLAUDE.md")

settings_path = os.path.join(cfg_dir, "settings.json")
auto_mem_enabled = True
if os.path.isfile(settings_path):
    try:
        st_obj = json.load(open(settings_path, "r", encoding="utf-8", errors="replace"))
        if isinstance(st_obj, dict) and "autoMemoryEnabled" in st_obj:
            auto_mem_enabled = bool(st_obj["autoMemoryEnabled"])
    except Exception:
        pass

valid_cwd = bool(cwd and cwd.startswith("/") and os.path.isdir(cwd))
proj_path = ""
proj_local_path = ""
if valid_cwd:
    alt_claude = os.path.join(cwd, ".claude", "CLAUDE.md")
    root_claude = os.path.join(cwd, "CLAUDE.md")
    proj_path = alt_claude if (not os.path.isfile(root_claude) and os.path.isfile(alt_claude)) else root_claude
    proj_local_path = os.path.join(cwd, "CLAUDE.local.md")

# Build project-dir -> real cwd map from JSONL files so Chinese/non-ASCII encoded dirs display their real path
proj_base = os.path.join(mem_root, "projects")
proj_cwd_map = {}
resolved_encoded = encoded_hint
if os.path.isdir(proj_base):
    for dname in os.listdir(proj_base):
        dpath = os.path.join(proj_base, dname)
        if not os.path.isdir(dpath): continue
        found_cwd = ""
        for jfp in sorted(glob.glob(os.path.join(dpath, "*.jsonl")), key=lambda p: os.path.getmtime(p), reverse=True)[:3]:
            try:
                with open(jfp, "r", encoding="utf-8", errors="ignore") as f:
                    for i, ln in enumerate(f):
                        if i > 12: break
                        o = json.loads(ln)
                        if o.get("cwd"):
                            found_cwd = str(o["cwd"]).rstrip("/") or "/"
                            break
            except Exception: pass
            if found_cwd: break
        proj_cwd_map[dname] = found_cwd
        if found_cwd and found_cwd == cwd:
            resolved_encoded = dname

auto_mem_dir = os.path.join(proj_base, resolved_encoded, "memory")

# Modular .claude/rules/*.md in current project
rules = []
if valid_cwd:
    rules_dir = os.path.join(cwd, ".claude", "rules")
    if os.path.isdir(rules_dir):
        for fp in sorted(glob.glob(os.path.join(rules_dir, "*.md")), key=lambda p: os.path.basename(p).lower())[:40]:
            c = read_f(fp)
            meta, lines, chars = parse_fm(c)
            rules.append({
                "name": os.path.basename(fp),
                "path": fp,
                "content": c,
                "lines": lines,
                "chars": chars,
                "meta": meta,
                "mtime": int(os.path.getmtime(fp) * 1000)
            })

# Auto-Memory files across all projects (highlighting current project & MEMORY.md index)
auto_files = []
if os.path.isdir(proj_base):
    for fp in sorted(glob.glob(os.path.join(proj_base, "*", "memory", "*.md")), key=lambda p: os.path.getmtime(p), reverse=True)[:60]:
        proj_key = os.path.basename(os.path.dirname(os.path.dirname(fp)))
        fname = os.path.basename(fp)
        c = read_f(fp)
        meta, lines, chars = parse_fm(c)
        is_cur = (proj_key == resolved_encoded)
        auto_files.append({
            "name": fname,
            "project": proj_key,
            "projectCwd": proj_cwd_map.get(proj_key) or (cwd if is_cur else proj_key),
            "isCurrentProject": is_cur,
            "isIndex": fname.upper() == "MEMORY.MD",
            "path": fp,
            "content": c,
            "lines": lines,
            "chars": chars,
            "overBudget": (fname.upper() == "MEMORY.MD" and lines > 200),
            "meta": meta,
            "mtime": int(os.path.getmtime(fp) * 1000)
        })
auto_files.sort(key=lambda x: (0 if x["isCurrentProject"] else 1, 0 if x["isIndex"] else 1, -x["mtime"]))

g_content = read_f(global_path)
_, g_lines, g_chars = parse_fm(g_content)
p_content = read_f(proj_path) if proj_path and proj_path != global_path else ""
_, p_lines, p_chars = parse_fm(p_content)
pl_content = read_f(proj_local_path) if proj_local_path else ""
_, pl_lines, pl_chars = parse_fm(pl_content)

cur_idx = next((f for f in auto_files if f["isCurrentProject"] and f["isIndex"]), None)

print(json.dumps({
    "cwd": cwd,
    "encodedProject": resolved_encoded,
    "autoMemoryDir": auto_mem_dir,
    "autoMemoryEnabled": auto_mem_enabled,
    "sharedHistory": shared_hist,
    "indexLines": cur_idx["lines"] if cur_idx else 0,
    "indexBudget": 200,
    "globalPath": global_path,
    "globalContent": g_content,
    "globalMeta": {"exists": os.path.isfile(global_path), "lines": g_lines, "chars": g_chars},
    "projectPath": proj_path,
    "projectContent": p_content,
    "projectMeta": {"exists": bool(proj_path and os.path.isfile(proj_path)), "lines": p_lines, "chars": p_chars},
    "projectLocalPath": proj_local_path,
    "projectLocalContent": pl_content,
    "projectLocalMeta": {"exists": bool(proj_local_path and os.path.isfile(proj_local_path)), "lines": pl_lines, "chars": pl_chars},
    "rules": rules,
    "autoFiles": auto_files
}))
`;
      const fallback = {
        cwd, encodedProject: encodedHint, autoMemoryDir: `/home/dev/.claude/projects/${encodedHint}/memory`,
        autoMemoryEnabled: true, sharedHistory: true, indexLines: 0, indexBudget: 200,
        globalPath: "/home/dev/.claude/CLAUDE.md", globalContent: "", globalMeta: { exists: false, lines: 0, chars: 0 },
        projectPath: "", projectContent: "", projectMeta: { exists: false, lines: 0, chars: 0 },
        projectLocalPath: "", projectLocalContent: "", projectLocalMeta: { exists: false, lines: 0, chars: 0 },
        rules: [], autoFiles: []
      };
      const r = await sshRun(`${ACTIVE_ENV_SOURCE_CMD} || true; python3 -c ${shellQuote(py)} ${shellQuote(cwd)} ${shellQuote(encodedHint)}`, 10000);
      if (!r.ok) return sendJson(res, fallback);
      return sendJson(res, parseLastJsonLine(r.stdout, fallback));
    }

    if (pathname === "/api/cli/memory" && req.method === "POST") {
      const body = await readBody(req);
      const scope = String(body.scope || "global");
      const content = String(body.content ?? "");
      const cwd = String(body.cwd || "/home/dev").trim().replace(/\/+$/, "") || "/home/dev";
      let targetExpr = 'if [ "${CLAUDE_CAGE_SHARED_HISTORY:-1}" != "0" ]; then TARGET="/home/dev/.claude/CLAUDE.md"; else CFG="${CLAUDE_CONFIG_DIR:-/home/dev/.claude}"; TARGET="$CFG/CLAUDE.md"; fi';
      let target = "/home/dev/.claude/CLAUDE.md";
      if (scope === "project") {
        if (!cwd.startsWith("/") || cwd.includes("..")) return sendJson(res, { ok: false, error: "无效项目目录" }, 400);
        const requested = String(body.path || "").trim();
        target = (requested && isSafeMemoryPath("project", requested, cwd)) ? requested : path.posix.join(cwd, "CLAUDE.md");
        targetExpr = `TARGET=${shellQuote(target)}`;
      } else if (scope === "project_local") {
        if (!cwd.startsWith("/") || cwd.includes("..")) return sendJson(res, { ok: false, error: "无效项目目录" }, 400);
        target = path.posix.join(cwd, "CLAUDE.local.md");
        targetExpr = `TARGET=${shellQuote(target)}`;
      } else if (scope === "rule") {
        if (!cwd.startsWith("/") || cwd.includes("..")) return sendJson(res, { ok: false, error: "无效项目目录" }, 400);
        let p = String(body.path || "").trim();
        if (!p && body.filename) {
          p = path.posix.join(cwd, ".claude", "rules", sanitizeMemoryFilename(body.filename, "rule.md"));
        }
        if (!isSafeMemoryPath("rule", p, cwd)) {
          return sendJson(res, { ok: false, error: "非法项目规则文件路径（仅限 .claude/rules/*.md）" }, 400);
        }
        target = p;
        targetExpr = `TARGET=${shellQuote(target)}`;
      } else if (scope === "auto") {
        let p = String(body.path || "").trim();
        if (!p && body.filename) {
          const autoDir = String(body.autoMemoryDir || "").trim()
            || `/home/dev/.claude/projects/${encodeClaudeProjectDir(cwd)}/memory`;
          p = path.posix.join(autoDir, sanitizeMemoryFilename(body.filename, "note.md"));
        }
        if (!isSafeMemoryPath("auto", p, cwd)) {
          return sendJson(res, { ok: false, error: "非法自动记忆文件路径" }, 400);
        }
        target = p;
        targetExpr = `TARGET=${shellQuote(target)}`;
      } else if (scope !== "global") {
        return sendJson(res, { ok: false, error: `未知记忆范围: ${scope}` }, 400);
      }

      const b64 = Buffer.from(content, "utf8").toString("base64");
      let postLinkCmd = "";
      if (scope === "auto" && body.addToIndex === true && !target.toUpperCase().endsWith("/MEMORY.MD")) {
        const fname = path.posix.basename(target);
        const idxPath = path.posix.join(path.posix.dirname(target), "MEMORY.md");
        const label = String(body.indexTitle || fname.replace(/\.md$/i, "")).replace(/[\r\n[\]]/g, " ").trim() || fname;
        const desc = String(body.indexDesc || "").replace(/[\r\n]/g, " ").trim();
        const entryLine = desc ? `- [${label}](${fname}) — ${desc}` : `- [${label}](${fname})`;
        const linkPy = `
import os, sys
idx, fname, line = sys.argv[1], sys.argv[2], sys.argv[3]
os.makedirs(os.path.dirname(idx), exist_ok=True)
cur = open(idx, "r", encoding="utf-8", errors="replace").read() if os.path.isfile(idx) else "# Auto-Memory 索引 (MEMORY.md)\\n\\n"
if f"({fname})" not in cur:
    if cur and not cur.endswith("\\n"): cur += "\\n"
    cur += line + "\\n"
    with open(idx, "w", encoding="utf-8") as wf: wf.write(cur)
`;
        postLinkCmd = ` && python3 -c ${shellQuote(linkPy)} ${shellQuote(idxPath)} ${shellQuote(fname)} ${shellQuote(entryLine)}`;
      }
      const cmd = `${ACTIVE_ENV_SOURCE_CMD} || true; ${targetExpr}; mkdir -p "$(dirname "$TARGET")" && echo ${shellQuote(b64)} | base64 -d > "$TARGET"${postLinkCmd} && printf '%s' "$TARGET"`;
      const r = await sshRun(cmd, 10000);
      return sendJson(res, { ok: r.ok, path: (r.stdout || "").trim() || target, error: r.ok ? "" : (r.stderr || "保存失败") });
    }

    if (pathname === "/api/cli/memory/delete" && req.method === "POST") {
      const body = await readBody(req);
      const scope = String(body.scope || "");
      const cwd = String(body.cwd || "/home/dev").trim().replace(/\/+$/, "") || "/home/dev";
      const target = String(body.path || "").trim();
      if (!["auto", "rule", "project_local"].includes(scope) || !isSafeMemoryPath(scope, target, cwd)) {
        return sendJson(res, { ok: false, error: "仅允许删除自动记忆文件、.claude/rules/*.md 或 CLAUDE.local.md" }, 400);
      }
      const r = await sshRun(`rm -f -- ${shellQuote(target)} && echo OK`, 8000);
      return sendJson(res, { ok: r.ok && r.stdout.includes("OK"), path: target, error: r.ok ? "" : (r.stderr || "删除失败") });
    }

    if (pathname === "/api/cli/memory/settings" && req.method === "POST") {
      const body = await readBody(req);
      const enabled = Boolean(body.autoMemoryEnabled);
      const py = `
import os, json, sys, tempfile
enabled = sys.argv[1] == "1"
cfg_dir = os.environ.get("CLAUDE_CONFIG_DIR") or "/home/dev/.claude"
os.makedirs(cfg_dir, exist_ok=True)
p = os.path.join(cfg_dir, "settings.json")
data = {}
if os.path.isfile(p):
    try:
        with open(p, "r", encoding="utf-8", errors="replace") as f:
            data = json.load(f)
    except Exception:
        data = {}
if not isinstance(data, dict): data = {}
data["autoMemoryEnabled"] = enabled
fd, tmp = tempfile.mkstemp(prefix="settings.", dir=cfg_dir)
try:
    with os.fdopen(fd, "w", encoding="utf-8") as wf:
        json.dump(data, wf, indent=2, ensure_ascii=False)
        wf.write("\\n")
    os.replace(tmp, p)
finally:
    if os.path.exists(tmp):
        try: os.remove(tmp)
        except Exception: pass
print(json.dumps({"ok": True, "autoMemoryEnabled": enabled, "path": p}))
`;
      const r = await sshRun(`${ACTIVE_ENV_SOURCE_CMD} || true; python3 -c ${shellQuote(py)} ${enabled ? "1" : "0"}`, 8000);
      if (!r.ok) return sendJson(res, { ok: false, error: (r.stderr || "更新设置失败").trim() }, 500);
      return sendJson(res, parseLastJsonLine(r.stdout, { ok: true, autoMemoryEnabled: enabled }));
    }

    if (pathname === "/api/vm/history" && req.method === "GET") {
      const py = `
import os, glob, json
cfg_dir = os.environ.get("CLAUDE_CONFIG_DIR") or "/home/dev/.claude"
base = os.path.join(cfg_dir, "projects")
out = []
if os.path.isdir(base):
    for fp in sorted(glob.glob(os.path.join(base, "*", "*.jsonl")), key=lambda p: os.path.getmtime(p), reverse=True)[:30]:
        sid = os.path.splitext(os.path.basename(fp))[0]
        cwd = ""; title = ""; cnt = 0
        try:
            with open(fp, "r", encoding="utf-8", errors="ignore") as f:
                for line in f:
                    try: obj = json.loads(line)
                    except Exception: continue
                    if not cwd and obj.get("cwd"): cwd = obj["cwd"]
                    if obj.get("type") == "user":
                        cnt += 1
                        if not title:
                            c = obj.get("message", {}).get("content", "")
                            if isinstance(c, str) and c.strip(): title = c.strip()
                            elif isinstance(c, list):
                                for b in c:
                                    if isinstance(b, dict) and b.get("type") == "text" and b.get("text", "").strip():
                                        title = b["text"].strip(); break
                    elif obj.get("type") == "assistant": cnt += 1
        except Exception: continue
        if cnt > 0:
            out.append({"sessionId": sid, "cwd": cwd or "/home/dev", "title": (title or sid)[:48], "msgCount": cnt, "mtime": int(os.path.getmtime(fp)*1000)})
print(json.dumps(out))
`;
      const r = await sshRun(`${ACTIVE_ENV_SOURCE_CMD} || true; python3 -c ${shellQuote(py)}`, 12000);
      return sendJson(res, { history: r.ok ? (parseLastJsonLine(r.stdout, []) || []) : [] });
    }

    // Sessions
    if (pathname === "/api/sessions" && req.method === "GET") {
      return sendJson(res, {
        sessions: [...sessions.values()].map((s) => ({
          id: s.id, agent: s.agent, title: s.title, cwd: s.cwd, claudeSessionId: s.claudeSessionId || "", alive: s.alive, createdAt: s.createdAt
        }))
      });
    }
    if (pathname === "/api/sessions" && req.method === "POST") {
      const body = await readBody(req);
      const agent = body.agent || "claude";
      if (agent === "claude") {
        // Check shared VPS seat lock BEFORE stopping Desktop or running preflight: NEVER interrupt Collab
        if (CONN_MODE === "vps") {
          const seat = await sshRun("if [ -x /usr/local/libexec/claude-cage-seat ]; then /usr/local/libexec/claude-cage-seat check-for-pty; else echo OK; fi", 10000);
          if (!seat.ok || !seat.stdout.includes("OK")) {
            return sendJson(res, { error: (seat.stderr || seat.stdout || "云端会话忙，暂不能启动终端 Claude").trim() }, 409);
          }
        }
        // Mandatory pre-flight environment gate before EVERY Claude CLI launch!
        const gate = await checkLaunchGate();
        if (!gate.ok) {
          return sendJson(res, { error: (gate.stderr || gate.stdout || "轨道1防封前置检查未通过，已拦截启动").trim() }, 403);
        }
        await sshRun("/usr/local/bin/claude-cage-desktop.sh stop 2>/dev/null || true", 6000);
        for (const [sid, s] of [...sessions.entries()]) if (s.agent === "claude") killSession(sid);
        invalidateStatus();
        // Pre-trust explicit Cage workspace directories so Claude Code does not block headless Chat mode on "> No, exit"
        const targetCwd = String(body.cwd || "/home/dev").trim().replace(/\/+$/, "") || "/home/dev";
        if (body.autoTrust !== false && (targetCwd === "/home/dev" || targetCwd.startsWith("/home/dev/projects/") || targetCwd.startsWith("/home/dev/win-mount/") || targetCwd.startsWith("/mnt/hgfs/"))) {
          await trustClaudeWorkspaceDir(targetCwd).catch(() => {});
        }
      }
      const id = `s_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
      const s = await createSession({ ...body, id, agent });
      return sendJson(res, { id: s.id, agent: s.agent, title: s.title, cwd: s.cwd, claudeSessionId: s.claudeSessionId || "", alive: s.alive });
    }
    if (pathname.startsWith("/api/sessions/") && req.method === "DELETE") {
      killSession(pathname.split("/").pop());
      return sendJson(res, { ok: true });
    }

    // Static files
    const rel = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
    const safeFile = path.resolve(path.join(__dirname, "public", rel));
    if (!safeFile.startsWith(path.resolve(__dirname, "public") + path.sep)) { res.writeHead(403); return res.end("Forbidden"); }
    if (staticFileIn(path.resolve(__dirname, 'public'), safeFile)) {
      const ext = path.extname(safeFile);
      res.writeHead(200, { "Content-Type": MIME[ext] || "application/octet-stream", "Cache-Control": "no-store" });
      return fs.createReadStream(safeFile).pipe(res);
    }
    res.writeHead(404);
    res.end("Not Found");
  } catch (err) {
    sendJson(res, { error: String(err?.message || err) }, 500);
  } finally { --activeHandlers; }
});

// ---------- Tri WebSocket Router (/ws/pty, /ws/desktop, /ws/browser) ----------
const wssPty = new WebSocketServer({ noServer: true });
const wssDesktop = new WebSocketServer({ noServer: true });
const wssBrowser = new WebSocketServer({ noServer: true });

server.on("upgrade", (req, socket, head) => {
  if (shuttingDown || !settingsCurrent()) return socket.destroy();
  cancelPendingExitShutdown();
  const lic = getLicenseStatus();
  if (!lic.valid) {
    socket.write("HTTP/1.1 403 Forbidden\r\n\r\n");
    socket.destroy();
    return;
  }
  if (!connectionReady || !localRequest(req,PORT,true)) return socket.destroy();
  const urlObj = new URL(req.url, 'http://' + HOST + ':' + PORT);
  if (urlObj.pathname === "/ws/pty") {
    wssPty.handleUpgrade(req, socket, head, (ws) => wssPty.emit("connection", ws, req));
  } else if (urlObj.pathname === "/ws/desktop") {
    wssDesktop.handleUpgrade(req, socket, head, (ws) => wssDesktop.emit("connection", ws, req));
  } else if (urlObj.pathname === "/ws/browser") {
    if (req.headers.origin !== `http://${HOST}:${PORT}` && req.headers.origin !== `http://localhost:${PORT}`) { socket.destroy(); return; }
    wssBrowser.handleUpgrade(req, socket, head, (ws) => wssBrowser.emit("connection", ws, req));
  } else {
    socket.destroy();
  }
});

wssPty.on("connection", (ws, req) => {
  const urlObj = new URL(req.url, `http://${HOST}:${PORT}`);
  const session = sessions.get(urlObj.searchParams.get("id"));
  if (!session) { ws.close(); return; }
  session.clients.add(ws);
  if (session.scrollback.length > 0) ws.send(JSON.stringify({ type: "output", data: session.scrollback.join("") }));
  if (!session.alive) ws.send(JSON.stringify({ type: "exit", code: session.exitCode ?? 0 }));
  ws.on("message", (raw) => {
    try {
      const msg = JSON.parse(raw.toString("utf8"));
      if (msg.type === "input" && typeof msg.data === "string" && session.alive && session.child?.stdin?.writable) {
        session.child.stdin.write(JSON.stringify({ t: "i", d: Buffer.from(msg.data, "utf8").toString("base64") }) + "\n");
      } else if (msg.type === "prompt" && typeof msg.data === "string" && session.alive && session.child?.stdin?.writable) {
        const delayMs = Math.max(60, Math.min(1500, Number(msg.delayMs) || 180));
        const submitStr = typeof msg.submit === "string" ? msg.submit : "\r";
        session.child.stdin.write(JSON.stringify({
          t: "p",
          d: Buffer.from(msg.data, "utf8").toString("base64"),
          s: Buffer.from(submitStr, "utf8").toString("base64"),
          submit: msg.submit !== false,
          delay_ms: delayMs
        }) + "\n");
      } else if (msg.type === "seq" && Array.isArray(msg.steps) && session.alive && session.child?.stdin?.writable) {
        const steps = msg.steps
          .filter((st) => st && typeof st.data === "string" && st.data.length > 0)
          .slice(0, 12)
          .map((st) => ({
            d: Buffer.from(st.data, "utf8").toString("base64"),
            delay_ms: Math.max(0, Math.min(2000, Number(st.delayMs) || 0))
          }));
        if (steps.length > 0) {
          session.child.stdin.write(JSON.stringify({ t: "seq", steps }) + "\n");
        }
      } else if (msg.type === "resize" && session.alive && session.child?.stdin?.writable) {
        session.child.stdin.write(JSON.stringify({ t: "r", c: Math.max(20, Number(msg.cols) || 120), r: Math.max(5, Number(msg.rows) || 34) }) + "\n");
      }
    } catch {}
  });
  ws.on("close", () => session.clients.delete(ws));
});

// Real TCP SSH local port forward (127.0.0.1:15920 -> VM 127.0.0.1:5920)
// Avoids Win32-OpenSSH `ssh -W` anonymous-pipe full-duplex deadlock on VNC clicks!
const VNC_LOCAL_PORT = 15920;
const BROWSER_LOCAL_PORT = 15921;
let vncTunnelProc = null;
let browserTunnelProc = null;
const browserInputScreens = new Map();
let vncTunnelStarting = null;
let browserTunnelStarting = null;

function resetVncTunnel() {
  vncTunnelStarting = null;
  if (vncTunnelProc) {
    const old = vncTunnelProc;
    vncTunnelProc = null;
    try { old.kill(); } catch {}
  }
}

function resetBrowserTunnel() {
  browserTunnelStarting = null;
  if (browserTunnelProc) {
    const old = browserTunnelProc;
    browserTunnelProc = null;
    try { old.kill(); } catch {}
  }
}

function isLocalPortOpen(port) {
  return new Promise((resolve) => {
    const s = net.connect(port, "127.0.0.1");
    const t = setTimeout(() => { s.destroy(); resolve(false); }, 300);
    s.on("connect", () => { clearTimeout(t); s.destroy(); resolve(true); });
    s.on("error", () => { clearTimeout(t); resolve(false); });
  });
}

async function ensureVncTcpTunnel() {
  if (vncTunnelProc && !vncTunnelProc.killed && (await isLocalPortOpen(VNC_LOCAL_PORT))) {
    return true;
  }
  if (vncTunnelStarting) return vncTunnelStarting;
  const p = (async () => {
    if (vncTunnelProc) {
      try { vncTunnelProc.kill(); } catch {}
      vncTunnelProc = null;
    }
    const proc = spawn("ssh", [
      "-N",
      "-o", "Compression=no",
      "-o", "IPQoS=throughput",
      "-o", "ExitOnForwardFailure=yes",
      "-L", `127.0.0.1:${VNC_LOCAL_PORT}:127.0.0.1:5920`,
      ...SSH_BASE_ARGS
    ], { windowsHide: true, stdio: "ignore" });
    vncTunnelProc = proc;
    proc.on("error", () => { if (vncTunnelProc === proc) vncTunnelProc = null; });
    proc.on("close", () => { if (vncTunnelProc === proc) vncTunnelProc = null; });

    for (let i = 0; i < 25; i++) {
      if (vncTunnelProc !== proc) return false;
      const open = await isLocalPortOpen(VNC_LOCAL_PORT);
      if (vncTunnelProc !== proc) return false;
      if (open) return true;
      await new Promise((r) => setTimeout(r, 150));
    }
    if (vncTunnelProc === proc) {
      vncTunnelProc = null;
      try { proc.kill(); } catch {}
    }
    return false;
  })();
  vncTunnelStarting = p;
  p.finally(() => { if (vncTunnelStarting === p) vncTunnelStarting = null; });
  return p;
}

async function ensureBrowserTcpTunnel() {
  if (browserTunnelProc && !browserTunnelProc.killed && (await isLocalPortOpen(BROWSER_LOCAL_PORT))) {
    return true;
  }
  if (browserTunnelStarting) return browserTunnelStarting;
  const p = (async () => {
    if (browserTunnelProc) {
      try { browserTunnelProc.kill(); } catch {}
      browserTunnelProc = null;
    }
    const proc = spawn("ssh", [
      "-T",
      "-o", "Compression=no",
      "-o", "IPQoS=throughput",
      "-o", "ExitOnForwardFailure=yes",
      "-L", `127.0.0.1:${BROWSER_LOCAL_PORT}:127.0.0.1:5921`,
      ...SSH_BASE_ARGS, browserInputCommand
    ], { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
    proc.browserInput = attachBrowserInput(proc);
    browserTunnelProc = proc;
    proc.on("error", () => { if (browserTunnelProc === proc) browserTunnelProc = null; });
    proc.on("close", () => { if (browserTunnelProc === proc) browserTunnelProc = null; });

    for (let i = 0; i < 25; i++) {
      if (browserTunnelProc !== proc) return false;
      const open = await isLocalPortOpen(BROWSER_LOCAL_PORT);
      if (browserTunnelProc !== proc) return false;
      if (open) return true;
      await new Promise((r) => setTimeout(r, 150));
    }
    if (browserTunnelProc === proc) {
      browserTunnelProc = null;
      try { proc.kill(); } catch {}
    }
    return false;
  })();
  browserTunnelStarting = p;
  p.finally(() => { if (browserTunnelStarting === p) browserTunnelStarting = null; });
  return p;
}

function bridgeVncWs(ws, localPort) {
  const sock = net.connect(localPort, "127.0.0.1");
  sock.setNoDelay(true);
  const HIGH_WATER = 262144;
  const LOW_WATER = 65536;
  let paused = false;
  let drainCheck = null;
  const clearDrain = () => { if (drainCheck) { clearInterval(drainCheck); drainCheck = null; } };
  sock.on("data", (chunk) => {
    if (ws.readyState !== 1) return;
    ws.send(chunk, { binary: true }, (err) => {
      if (err) { clearDrain(); try { sock.destroy(); } catch {} }
    });
    if (!paused && ws.bufferedAmount > HIGH_WATER) {
      paused = true;
      sock.pause();
      if (!drainCheck) {
        drainCheck = setInterval(() => {
          if (ws.readyState !== 1 || sock.destroyed) { clearDrain(); return; }
          if (ws.bufferedAmount <= LOW_WATER) {
            clearDrain();
            paused = false;
            sock.resume();
          }
        }, 25);
      }
    }
  });
  sock.on("close", () => { clearDrain(); try { ws.close(); } catch {} });
  sock.on("error", () => { clearDrain(); try { sock.destroy(); } catch {} try { ws.close(); } catch {} });
  ws.on("message", (data) => {
    if (!sock.destroyed && sock.writable) {
      sock.write(Buffer.isBuffer(data) ? data : Buffer.from(data));
    }
  });
  ws.on("error", () => { clearDrain(); try { sock.destroy(); } catch {} });
  ws.on("close", () => { clearDrain(); try { sock.destroy(); } catch {} });
}

async function screenGate(ws) {
  if (CONN_MODE !== "vps") return true;
  if (!(await checkLaunchGate()).ok) { ws.close(1008, "Environment preflight failed"); return false; }
  return ws.readyState === 1;
}

wssDesktop.on("connection", async (ws) => {
  ws.on("error", () => {});
  if (!(await screenGate(ws))) return;
  const ready = await ensureVncTcpTunnel();
  if (!ready || ws.readyState !== 1) { try { ws.close(); } catch {} return; }
  bridgeVncWs(ws, VNC_LOCAL_PORT);
});

wssBrowser.on("connection", async (ws, req) => {
  ws.on("error", () => {});
  const id = new URL(req.url, `http://${HOST}:${PORT}`).searchParams.get('screen');
  if (!(await screenGate(ws))) return;
  const ready = await ensureBrowserTcpTunnel();
  if (!ready || ws.readyState !== 1) { try { ws.close(); } catch {} return; }
  if (/^[0-9a-f-]{36}$/i.test(id || '') && !browserInputScreens.has(id)) {
    browserInputScreens.set(id, {ws, proc:browserTunnelProc});
    ws.once('close', () => browserInputScreens.delete(id));
  }
  bridgeVncWs(ws, BROWSER_LOCAL_PORT);
});

server.on("error", (err) => {
  if (err.code === "EADDRINUSE") process.exit(0);
  console.error(err);
  process.exit(1);
});

for (const sig of ['SIGINT','SIGTERM']) {
  process.on(sig, () => {
    cancelPendingExitShutdown();
    void attemptExit('signal',activityGeneration);
  });
}

process.on("exit", () => {
  if (serverStartedListening) syncCollabStateSnapshot({ cageUiRunning: false });
});

server.listen(PORT, HOST, () => {
  PORT=server.address().port;
  const marker = path.join(APP_DATA_DIR,'managed-process.json');
  atomicSettings(marker,readSettings(marker),{pid:process.pid,port:PORT});
  writeAcpEndpointDescriptor();
  serverStartedListening = true;
  process.send?.({type:'cage-ready',pid:process.pid,port:server.address().port});
  console.log(`Claude Cage VM UI listening on http://${HOST}:${PORT}`);
  syncCollabStateSnapshot({
    cageUiRunning: true,
    cageUiUrl: `http://127.0.0.1:${PORT}`,
  });
  server.once('close',operations.stop);
  if (!connectionReady || !getLicenseStatus().valid) return;
  operations.start();
  localExecBackend.start().then(async () => {
    if (!localExecBackend.isLocal() && getLicenseStatus().valid) {
      await ensureMountDaemon({ensureMounted:false});
    }
  }).catch(() => {});
});
