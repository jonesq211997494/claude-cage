// AgentCollab -> Cage ACP executable. Project opt-in is local to Cage, never supplied by a prompt.
// Automatically wakes the standalone mount-daemon when needed, supports subdirectory inheritance,
// guards write-mode turns, and queues behind busy collab seats with immediate abort support.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PreLaunchFailure, serve, TurnFailure } from './acp-server.mjs';
import { SeatBusyError, sshTransport } from './ssh-transport.mjs';
import { acquireProjectWriteLock } from './write-guard.mjs';
import { pinConnection, readSettings, policyCompatible } from '../connection-policy.mjs';
import { getProjectExecPolicy } from '../local-exec-bridge.mjs';
import { projectExecError } from '../win-local-exec.mjs';
import { parseMounts, parseProjects } from './project-policy.mjs';
import { ensureMountDaemon, getMountDaemonStatus } from '../mount-client.mjs';
import { probeLiveCageAuth, readCollabStateSnapshot } from './cage-auth-probe.mjs';

const UNSAFE_SEG_RE = /[/\\\p{Cc}\p{Cf}]/u;
const MAX_REMOTE_DEPTH = 16;

export function getRelativeInsideRoot(rootReal, targetReal) {
  if (typeof rootReal !== 'string' || typeof targetReal !== 'string' || !rootReal || !targetReal) {
    return null;
  }
  const rel = path.relative(rootReal, targetReal);
  if (rel === '') return '';
  if (rel === '..' || rel.startsWith('..' + path.sep) || rel.startsWith('../') || path.isAbsolute(rel)) {
    return null;
  }
  const segs = rel.split(path.sep).filter(Boolean);
  for (const seg of segs) {
    if (!seg || seg === '.' || seg === '..' || UNSAFE_SEG_RE.test(seg)) {
      return null;
    }
  }
  return rel;
}

export function findAllowEntry(allowed, localReal) {
  if (!Array.isArray(allowed) || typeof localReal !== 'string' || !localReal) return null;
  let best = null;
  let bestDepth = Infinity;
  for (const item of allowed) {
    const rawPath = typeof item === 'string' ? item : item?.path;
    const mode = typeof item === 'object' && item?.mode === 'rw' ? 'rw' : 'ro';
    const localExec = Boolean(typeof item === 'object' && mode === 'rw' && item?.localExec === true);
    if (typeof rawPath !== 'string' || !path.isAbsolute(rawPath)) continue;
    let allowReal;
    try {
      allowReal = fs.realpathSync.native(rawPath);
    } catch {
      continue;
    }
    const rel = getRelativeInsideRoot(allowReal, localReal);
    if (rel === null) continue;
    const depth = rel ? rel.split(path.sep).filter(Boolean).length : 0;
    if (depth < bestDepth) {
      bestDepth = depth;
      best = { path: allowReal, mode, localExec, rel };
    }
  }
  return best;
}

export function findLiveMount(mounts, localReal) {
  if (!Array.isArray(mounts) || typeof localReal !== 'string' || !localReal) return null;
  let bestDepth = Infinity;
  let bestMatches = [];
  for (const m of mounts) {
    if (!m || typeof m.localPath !== 'string' || !path.isAbsolute(m.localPath) || !fs.existsSync(m.localPath)) {
      continue;
    }
    let mountReal;
    try {
      mountReal = fs.realpathSync.native(m.localPath);
    } catch {
      continue;
    }
    const rel = getRelativeInsideRoot(mountReal, localReal);
    if (rel === null) continue;
    const segs = rel ? rel.split(path.sep).filter(Boolean) : [];
    const depth = segs.length;
    if (depth < bestDepth) {
      bestDepth = depth;
      bestMatches = [{ mount: m, mountReal, segs }];
    } else if (depth === bestDepth) {
      bestMatches.push({ mount: m, mountReal, segs });
    }
  }
  if (bestMatches.length !== 1) return null;
  const { mount, mountReal, segs } = bestMatches[0];
  if (typeof mount.name !== 'string' || !mount.name || UNSAFE_SEG_RE.test(mount.name) || ['.', '..'].includes(mount.name)) {
    return null;
  }
  if (1 + segs.length > MAX_REMOTE_DEPTH) {
    return null;
  }
  const relPosix = segs.join('/');
  const remoteRoot = '/home/dev/win-mount/' + mount.name + (relPosix ? '/' + relPosix : '');
  return { mount, mountReal, relPosix, remoteRoot };
}

export function resolveCollabProject(allowed, mounts, cwdPath) {
  if (typeof cwdPath !== 'string' || !cwdPath) return null;
  let local;
  try {
    local = fs.realpathSync.native(cwdPath);
  } catch {
    return null;
  }
  const allowEntry = findAllowEntry(allowed, local); // opt-in list; never adopt all existing live mounts
  if (!allowEntry) return null;
  const mountMatch = findLiveMount(mounts, local);
  if (!mountMatch) return null;
  const maxMode = allowEntry.mode === 'rw' && !mountMatch.mount.readOnly ? 'rw' : 'ro';
  const allowLocalExec = Boolean(maxMode === 'rw' && allowEntry.localExec === true);
  return {
    project: local,
    remoteRoot: mountMatch.remoteRoot,
    maxMode,
    allowLocalExec,
    allowEntry,
    mount: mountMatch.mount,
  };
}

export function abortableSleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new PreLaunchFailure('已取消排队等待'));
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(new PreLaunchFailure('已取消排队等待'));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, Math.max(0, ms));
    timer.unref?.();
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export async function runWithSeatQueue(runAttempt, turnOpts, {
  maxWaitMs = (process.env.CAGE_SEAT_WAIT_MS !== undefined && process.env.CAGE_SEAT_WAIT_MS !== ''
    ? Number(process.env.CAGE_SEAT_WAIT_MS)
    : 90_000),
  baseDelayMs = 2000,
  jitterMs = 400,
  now = () => Date.now(),
  random = () => Math.random(),
} = {}) {
  const limitMs = Number.isFinite(maxWaitMs) && maxWaitMs >= 0 ? maxWaitMs : 90_000;
  const startedAt = now();
  let attempt = 0;
  while (true) {
    if (turnOpts?.signal?.aborted) {
      throw new PreLaunchFailure('已取消排队等待');
    }
    attempt += 1;
    try {
      return await runAttempt(turnOpts);
    } catch (err) {
      if (!(err instanceof SeatBusyError) || err.holder !== 'collab') {
        throw err;
      }
      if (turnOpts?.signal?.aborted) {
        throw new PreLaunchFailure('已取消排队等待');
      }
      const elapsedMs = Math.max(0, now() - startedAt);
      const remainingMs = limitMs - elapsedMs;
      if (remainingMs <= 0) {
        throw new SeatBusyError(
          'collab',
          `另一个协同任务正在使用云端 Claude 席位，排队等待已超时（${Math.round(limitMs / 1000)}秒）；请稍后重试`,
        );
      }
      const delay = baseDelayMs + Math.floor(Math.max(0, Math.min(0.999999, random())) * jitterMs);
      const waitMs = Math.min(remainingMs, Math.max(1, delay));
      try {
        turnOpts?.onQueueWait?.({
          attempt,
          holder: err.holder,
          waitMs,
          elapsedMs,
          maxWaitMs: limitMs,
          message: `另一个协同任务正在使用云端席位，第 ${attempt} 次排队等待（约 ${Math.ceil(waitMs / 1000)}s）…`,
        });
      } catch {}
      await abortableSleep(waitMs, turnOpts?.signal);
    }
  }
}

// Initialization is discovery, not a request to connect or to run anything.
export function cachedAuth(base, now = Date.now()) {
  const a = readCollabStateSnapshot(base)?.readOnly?.account;
  if (a && a.checkedAt <= now && now < a.expiresAt && now - a.checkedAt < 10000 && ['logged-in','logged-out'].includes(a.state)) {
    return {ok:true,loggedIn:a.state === 'logged-in',checkedAt:a.checkedAt};
  }
  return {ok:false,loggedIn:null,checkedAt:null};
}

export function pinProject(base, cwd) {
  const connection = pinConnection(path.join(base,'app-config.json'));
  const denied = () => { throw new PreLaunchFailure('连接、后台实例、挂载或项目权限已变化，请重新核对；未发送任务'); };
  const read = name => readSettings(path.join(base,name));
  const resolve = () => {
    try {
      if (!connection.matches() || connection.config.connectionMode !== 'vps' ||
          ['collab-projects.lock','live-mounts.lock'].some(name => read(name) !== null)) denied();
      const project = resolveCollabProject(parseProjects(read('collab-projects.json')),parseMounts(read('live-mounts.json')),cwd);
      if (!project) denied();
      if (projectExecError(getProjectExecPolicy(base),project.project)) project.allowLocalExec = false;
      return project;
    } catch { denied(); }
  };
  const initial = resolve();
  const check = opts => {
    const current = resolve();
    if (JSON.stringify(current) !== JSON.stringify(initial) || !['ro','rw'].includes(opts.mode) ||
        (opts.mode === 'rw' && current.maxMode !== 'rw') || typeof opts.localExec !== 'boolean' ||
        (opts.localExec && (opts.mode !== 'rw' || !current.allowLocalExec)) || opts.signal?.aborted) denied();
  };
  const checkOwner = (opts,st,id) => {
    check(opts);
    if (!policyCompatible(st) || st.instanceId !== id || st.busy !== false || st.unknown !== false ||
        st.state !== 'mounted' || st.mounted !== true || st.remoteMounted !== true || st.tunnelUp !== true) denied();
  };
  return {config:connection.config,initial,check,checkOwner};
}

function isMainModule() {
  if (!process.argv[1]) return false;
  try {
    const a = fs.realpathSync.native(process.argv[1]);
    const b = fs.realpathSync.native(fileURLToPath(import.meta.url));
    return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
  } catch {
    return path.resolve(process.argv[1]).toLowerCase() === path.resolve(fileURLToPath(import.meta.url)).toLowerCase();
  }
}

if (isMainModule()) {
  const base = process.env.CAGE_APP_DATA_DIR || path.join(process.env.LOCALAPPDATA, 'ClaudeCage');

  // Direct CLI mode: `node cage-acp.mjs --probe-auth [--force]` for fast AgentCollab live auth check
  if (process.argv.includes('--probe-auth')) {
    const force = process.argv.includes('--force');
    probeLiveCageAuth(base, { maxCacheAgeMs: force ? 0 : 15000, timeoutMs: 9000, force })
      .then((snap) => {
        process.stdout.write(JSON.stringify(snap) + '\n');
        process.exit(0);
      })
      .catch((err) => {
        process.stdout.write(JSON.stringify({ ok: false, loggedIn: null, error: String(err?.message || err) }) + '\n');
        process.exit(0);
      });
  } else {
    let project, remoteRoot, maxMode = 'ro', allowLocalExec = false, transport;
    try {
      const guard = pinProject(base,process.cwd());
      const resolved = guard.initial;
      const rawTransport = sshTransport(guard.config,resolved.remoteRoot);
      project = resolved.project;
      remoteRoot = resolved.remoteRoot;
      maxMode = resolved.maxMode;
      allowLocalExec = resolved.allowLocalExec;
      transport = async (turnOpts) => {
        guard.check(turnOpts);
        const m = await ensureMountDaemon({ensureMounted:true,reuse:true});
        guard.checkOwner(turnOpts,m,m.instanceId);
        const recheck = async () => guard.checkOwner(turnOpts,await getMountDaemonStatus(),m.instanceId);
        let releaseWriteLock = null;
        if (turnOpts.mode === 'rw') {
          releaseWriteLock = acquireProjectWriteLock(path.join(base, 'project-write-locks'), project, turnOpts.sessionId);
        }
        try {
          return await runWithSeatQueue(async opts => {
            await recheck();
            return rawTransport({...opts,beforePrompt:recheck});
          },turnOpts);
        } finally {
          if (releaseWriteLock) releaseWriteLock();
        }
      };
    } catch { /* detection still works; session/new refuses this directory before persisting a binding */ }

    serve({
      project,
      remoteRoot,
      maxMode,
      allowLocalExec,
      defaultModel: process.env.CAGE_CLAUDE_MODEL || '',
      defaultEffort: process.env.CAGE_CLAUDE_EFFORT || '',
      stateDir: path.join(base, 'collab-bindings'),
      probeAuth: () => cachedAuth(base),
      runTurn: transport ?? (async () => { throw new TurnFailure('项目未绑定'); }),
    });
  }
}
