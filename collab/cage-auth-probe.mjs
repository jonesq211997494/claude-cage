// Live read-only Claude account status probe & non-secret local snapshot cache for AgentCollab.
// Strictly stores status metadata only (loggedIn, accountId, name, email, plan, sharedHistory) — NEVER tokens or keys.
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { observation, projectReadOnly, seatObservation } from './read-only.mjs';
import { pinConnection } from '../connection-policy.mjs';

export const ACCOUNT_STATUS_FILE = 'account-status.json';
export const COLLAB_STATE_FILE = 'collab-state.json';

const ALLOWED_SEAT_HOLDERS = new Set(['collab', 'pty', 'desktop', 'local-vm', 'stray', 'unknown', 'none']);
const SECRET_KEY_RE = /(?:api[_-]?key|auth[_-]?token|access[_-]?token|refresh[_-]?token|bearer[_-]?token|exec[_-]?token|session[_-]?token|id[_-]?token|secret|password|passwd|private[_-]?key|cookie|authorization|credential)/i;

function readJsonSafe(filePath) {
  try {
    if (!fs.existsSync(filePath)) return null;
    return JSON.parse(fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, ''));
  } catch {
    return null;
  }
}

function atomicWriteJson(filePath, obj) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2, 8)}`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(obj, null, 2) + '\n', {flag:'wx',mode:0o600});
    fs.renameSync(tmp, filePath);
  } finally { try { fs.unlinkSync(tmp); } catch {} }
}

function sanitizePercent(v) {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  if (!Number.isFinite(n)) return null;
  return Math.max(0, Math.min(100, n));
}

function sanitizeIsoOrNull(v) {
  if (typeof v !== 'string') return null;
  const s = v.trim();
  return /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/.test(s) && Number.isFinite(Date.parse(s)) ? s : null;
}

function sanitizeQuota(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  return {
    supported: raw.supported === true,
    fiveHourPercent: sanitizePercent(raw.fiveHourPercent),
    fiveHourResetsAt: sanitizeIsoOrNull(raw.fiveHourResetsAt),
    sevenDayPercent: sanitizePercent(raw.sevenDayPercent),
    sevenDayResetsAt: sanitizeIsoOrNull(raw.sevenDayResetsAt),
    fetchedAt: timestamp(raw.fetchedAt),
  };
}

function timestamp(n) {
  return Number.isSafeInteger(n) && n > 0 && n <= Date.now() ? n : null;
}

function safeText(value) {
  return typeof value === 'string' && value.length <= 128 && !/[\x00-\x1f]|sk-|bearer|https?:|cookie|password|token|private key|api[_-]?key/i.test(value) ? value : '';
}

function sanitizeSeat(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const state = seatObservation(raw).state;
  const seat = {anyBusy:state === 'unknown' ? null : state === 'busy'};
  for (const k of ['collabBusy','ptyClaudeBusy','desktopRunning','desktopStarting','strayClaudeRunning','localVmActive']) {
    seat[k] = typeof raw[k] === 'boolean' ? raw[k] : null;
  }
  seat.holder = state === 'idle' ? 'none' : state === 'busy' && ALLOWED_SEAT_HOLDERS.has(raw.holder) && raw.holder !== 'none' ? raw.holder : 'unknown';
  if (timestamp(raw.checkedAt)) seat.checkedAt = raw.checkedAt;
  return seat;
}

// Legacy fields have a closed schema too: do not copy arbitrary previous state,
// nested diagnostics, addresses, file names, or values hidden under innocuous keys.
function collabFields(raw) {
  const out = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const key of ['mounted','mountCount','connected','mountActive','localExecReady','cageUiRunning','localExecPort','ctlPort','daemonPid','updatedAt','mountExpiresAt']) {
    if (SECRET_KEY_RE.test(key) || !Object.hasOwn(raw,key)) continue;
    const v = raw[key];
    if (['mounted','connected','mountActive','localExecReady','cageUiRunning'].includes(key)) {
      if (typeof v === 'boolean') out[key] = v;
    } else if (Number.isSafeInteger(v) && v >= 0 || key === 'daemonPid' && v === null) out[key] = v;
  }
  if (typeof raw.mountInstanceId === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(raw.mountInstanceId)) out.mountInstanceId = raw.mountInstanceId;
  if (typeof raw.cageUiUrl === 'string' && /^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}\/?$/.test(raw.cageUiUrl) && Number(raw.cageUiUrl.split(':').at(-1).replace('/','')) <= 65535) out.cageUiUrl = raw.cageUiUrl;
  if (Object.hasOwn(raw,'seat')) out.seat = ['idle','busy','unknown'].includes(raw.seat) ? raw.seat : sanitizeSeat(raw.seat);
  if (raw.usage && typeof raw.usage === 'object') {
    out.usage = {};
    for (const k of ['inputTokens','outputTokens','cacheReadTokens','cacheWriteTokens']) {
      if (Number.isSafeInteger(raw.usage[k]) && raw.usage[k] >= 0) out.usage[k] = raw.usage[k];
    }
  }
  const groups = projectReadOnly(raw.readOnly);
  if (groups) out.readOnly = groups;
  return out;
}

export function buildNonSecretAccountSnapshot(data) {
  if (!data || typeof data !== 'object') return null;
  if (data.accounts !== undefined && (!Array.isArray(data.accounts) || !data.accounts.length)) return null;
  const accounts = data.accounts ?? [];
  if (accounts.length && !data.activeId && !data.claudeAccountId) return null;
  const activeId = safeText(data.activeId ?? data.claudeAccountId ?? 'default');
  if (!activeId || !/^[a-zA-Z0-9_.-]+$/.test(activeId)) return null;
  const matches = accounts.filter(a => a?.id === activeId);
  if (accounts.length && (matches.length !== 1 || accounts.some(a => typeof a?.id !== 'string' ||
      !a.id || (a.active !== undefined && a.active !== (a.id === activeId))) ||
      new Set(accounts.map(a => a.id)).size !== accounts.length)) return null;
  const active = matches[0];
  const loggedIn = active ? active.loggedIn : data.loggedIn ?? data.claudeLoggedIn;
  if (typeof loggedIn !== 'boolean') return null;
  const quota = data.quota?.activeId !== undefined && data.quota.activeId !== activeId ? null : sanitizeQuota(data.quota);
  const seat = sanitizeSeat(data.seat);
  return {
    ok: (data.ok === true || data.ok === undefined) && !data.offline && !data.unknown && !data.resultUnknown && !data.error,
    loggedIn,
    activeId,
    activeName: safeText(active?.name || data.activeName || (activeId === 'default' ? '默认主号' : activeId)),
    email: safeText(active?.email || data.email || data.claudeEmail || ''),
    subscriptionType: safeText(active?.subscriptionType || data.subscriptionType || data.claudeSub || ''),
    authMethod: safeText(active?.authMethod || data.authMethod || data.claudeAuthMethod || (loggedIn ? 'claude.ai' : 'none')),
    sharedHistory: typeof data.sharedHistory === 'boolean' ? data.sharedHistory : true,
    accountCount: accounts.length || (typeof data.accountCount === 'number' ? data.accountCount : 1),
    desktopRunning: Boolean(data.desktop?.running ?? data.desktopRunning ?? data.claudeDesktopRunning ?? false),
    claudeVersion: safeText(data.claudeVersion || ''),
    checkedAt: timestamp(data.checkedAt),
    ...(quota ? { quota } : {}),
    ...(seat ? { seat } : {}),
  };
}

export function writeAccountStatusSnapshot(baseDir, data) {
  if (!baseDir) return null;
  const snap = buildNonSecretAccountSnapshot({...data, checkedAt: data?.checkedAt === undefined ? Date.now() : data.checkedAt});
  const account = observation('account',snap?.ok && snap.checkedAt ? (snap.loggedIn ? 'logged-in' : 'logged-out') : 'unknown', {}, snap?.checkedAt || Date.now());
  writeCollabStateSnapshot(baseDir, {readOnly:{schema:1, account,
    ...(data?.seat !== undefined ? {seat:seatObservation(data.seat,snap?.checkedAt ?? null)} : {})}});
  try {
    const target = path.join(baseDir, ACCOUNT_STATUS_FILE);
    if (!snap) {
      atomicWriteJson(target,{ok:false,loggedIn:null,checkedAt:null});
      return null;
    }
    if (!snap.quota) {
      const existingRaw = readJsonSafe(target);
      const existingActiveId = String(existingRaw?.activeId || existingRaw?.claudeAccountId || 'default');
      if (existingRaw?.quota && existingActiveId === snap.activeId) {
        const preserved = sanitizeQuota(existingRaw.quota);
        if (preserved) snap.quota = preserved;
      }
    }
    atomicWriteJson(target, snap);
    return snap;
  } catch {
    return snap;
  }
}

export function updateAccountQuotaSnapshot(baseDir, quotaObj) {
  if (!baseDir || !quotaObj || typeof quotaObj !== 'object') return null;
  const quota = sanitizeQuota(quotaObj);
  if (!quota) return null;
  const target = path.join(baseDir, ACCOUNT_STATUS_FILE);
  const existing = readAccountStatusSnapshot(baseDir);
  if (existing && quotaObj.activeId !== undefined && quotaObj.activeId !== existing.activeId) return null;
  const next = existing
    ? { ...existing, quota }
    : {
        ok: false,
        activeId: safeText(quotaObj.activeId || 'default'),
        quota,
        checkedAt: null,
      };
  try {
    atomicWriteJson(target, next);
  } catch {}
  return next;
}

export function readAccountStatusSnapshot(baseDir) {
  if (!baseDir) return null;
  const raw = readJsonSafe(path.join(baseDir, ACCOUNT_STATUS_FILE));
  return buildNonSecretAccountSnapshot(raw);
}

export function writeCollabStateSnapshot(baseDir, patchObj, {owner, reset = false} = {}) {
  if (!baseDir || !patchObj || typeof patchObj !== 'object' || Array.isArray(patchObj)) return null;
  const target = path.join(baseDir, COLLAB_STATE_FILE);
  const lock = target + '.lock';
  let fd;
  try {
    fs.mkdirSync(baseDir,{recursive:true});
    // A contending writer skips a sample; it cannot overwrite another writer's new observation.
    fd = fs.openSync(lock, 'wx', 0o600);
    const prev = reset ? {} : collabFields(readJsonSafe(target));
    if (owner && prev.mountInstanceId && prev.mountInstanceId !== owner) return null;
    const patch = collabFields(patchObj);
    const next = {...prev, ...patch, updatedAt:Date.now()};
    if (patch.readOnly) {
      next.readOnly = {...prev.readOnly};
      for (const [key,value] of Object.entries(patch.readOnly)) {
        if (key !== 'schema' && next.readOnly[key]?.checkedAt > value.checkedAt) continue;
        next.readOnly[key] = value;
      }
    }
    atomicWriteJson(target,next);
    return next;
  } catch { return null; }
  finally {
    if (fd !== undefined) { fs.closeSync(fd); try { fs.unlinkSync(lock); } catch {} }
  }
}

export function invalidateConnectionSnapshots(baseDir) {
  // Do not carry login, quota or mount evidence across a committed retarget.
  atomicWriteJson(path.join(baseDir,ACCOUNT_STATUS_FILE),{ok:false,loggedIn:null,checkedAt:null});
  if (!writeCollabStateSnapshot(baseDir,{connected:false,localExecReady:false,mountActive:false},{reset:true})) throw Error('状态快照正在写入，请稍后复查');
}

export function readCollabStateSnapshot(baseDir) {
  const raw = baseDir && readJsonSafe(path.join(baseDir,COLLAB_STATE_FILE));
  return raw && typeof raw === 'object' && !Array.isArray(raw) ? collabFields(raw) : null;
}

function buildSshArgsFromConfig(cfg) {
  const keyArgs = cfg.sshKey && fs.existsSync(cfg.sshKey) ? ['-i', cfg.sshKey] : [];
  return [
    '-T',
    ...keyArgs,
    '-p', String(cfg.sshPort || 22),
    '-o', 'BatchMode=yes',
    '-o', 'ConnectTimeout=5',
    '-o', 'ClearAllForwardings=yes',
    '-o', 'ForwardAgent=no',
    '-o', 'IdentitiesOnly=yes',
    '-o', 'StrictHostKeyChecking=yes', '-o', 'UpdateHostKeys=no',
    `${cfg.vmUser || 'dev'}@${cfg.vmIp}`,
  ];
}

function resolveSshBin() {
  if (process.platform === 'win32' && process.env.SystemRoot) {
    const winSsh = path.join(process.env.SystemRoot, 'System32', 'OpenSSH', 'ssh.exe');
    if (fs.existsSync(winSsh)) return winSsh;
  }
  return 'ssh';
}

export function probeLiveCageAuth(baseDir, { maxCacheAgeMs = 15000, timeoutMs = 9000, force = false } = {}) {
  const cached = readAccountStatusSnapshot(baseDir);
  if (!force && cached?.ok && cached.checkedAt && Date.now() - cached.checkedAt < maxCacheAgeMs) {
    return Promise.resolve({ ...cached, source: 'cache' });
  }
  const pin = pinConnection(path.join(baseDir,'app-config.json'));
  const cfg = pin.config;
  if (!pin.matches() || !cfg.vmIp || !cfg.sshKey || !fs.existsSync(cfg.sshKey)) {
    return Promise.resolve(cached ? { ...cached, source: 'cache-stale' } : { ok: false, loggedIn: null, error: '未找到 Claude Cage 主机配置' });
  }

  const remoteCmd = [
    'if [ -x /usr/local/libexec/claude-cage-account ]; then /usr/local/libexec/claude-cage-account status;',
    'elif [ -x /home/dev/.local/bin/claude-cage-account ]; then /home/dev/.local/bin/claude-cage-account status;',
    'else [ -r /home/dev/.local/state/claude-cage/active-account.env ] && . /home/dev/.local/state/claude-cage/active-account.env; /home/dev/.local/bin/claude auth status </dev/null; fi',
  ].join(' ');

  return new Promise((resolve) => {
    execFile(
      resolveSshBin(),
      [...buildSshArgsFromConfig(cfg), remoteCmd],
      { timeout: timeoutMs, windowsHide: true, maxBuffer: 1024 * 1024 },
      (err, stdout) => {
        if (!pin.matches()) return resolve({ok:false,loggedIn:null,error:'连接已变化，请复查'});
        if (!err && stdout) {
          const lines = String(stdout).split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
          for (let i = lines.length - 1; i >= 0; i--) {
            try {
              const parsed = JSON.parse(lines[i]);
              const snap = writeAccountStatusSnapshot(baseDir, { ...parsed, checkedAt: Date.now() });
              if (snap) {
                resolve({ ...snap, source: 'live-ssh' });
                return;
              }
            } catch {}
          }
        }
        if (cached) {
          resolve({ ...cached, source: 'cache-fallback' });
        } else {
          resolve({ ok: false, loggedIn: null, error: '无法确认登录状态' });
        }
      },
    );
  });
}
