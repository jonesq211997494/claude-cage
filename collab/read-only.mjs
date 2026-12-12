// Projection only. No file, transport, discovery or execution dependencies.
import { seatBlock } from '../public/account-flow.mjs';

const states = {
  account: ['logged-in','logged-out'], seat: ['idle','busy'],
  authorization: ['matched','mismatch','none'], mount: ['mounted','unmounted'],
  compute: ['ready','busy','disabled','unavailable'],
};
const limit = name => name === 'mount' ? 75000 : 15000;
const count = n => Number.isSafeInteger(n) && n >= 0 ? n : null;
export function observation(name, state, extra = {}, checkedAt = Date.now()) {
  const value = { state: states[name].includes(state) ? state : 'unknown', checkedAt, expiresAt: checkedAt + limit(name) };
  if (name === 'mount') {
    value.mode = ['vmware','vps'].includes(extra.mode) ? extra.mode : 'unknown';
    if (value.mode !== 'vps') value.state = 'unknown';
  }
  if (name === 'compute') {
    value.runningCount = count(extra.runningCount);
    if (value.state === 'busy' ? !value.runningCount : value.runningCount !== 0) value.state = 'unknown';
  }
  if (name === 'authorization') {
    value.projectCount = count(extra.projectCount);
    if (value.projectCount === null || (value.state === 'matched' && !value.projectCount) ||
        (value.state === 'none' && value.projectCount !== 0)) value.state = 'unknown';
  }
  return value;
}

// A partial writer never re-dates a sibling observation or adopts a future schema.
export function projectReadOnly(raw, now = Date.now()) {
  if (!Number.isSafeInteger(now) || now <= 0 || raw?.schema !== 1) return null;
  const out = {schema:1};
  for (const key of Object.keys(states)) {
    if (!Object.hasOwn(raw,key)) continue;
    const group = raw[key];
    const at = group?.checkedAt, end = group?.expiresAt;
    if (!Number.isSafeInteger(at) || !Number.isSafeInteger(end) || at <= 0 || at > now || end <= now || end - at > limit(key)) continue;
    out[key] = {...observation(key, group.state, group, at), expiresAt:end};
  }
  return out;
}

export function seatObservation(seat, observedAt = Date.now()) {
  const at = seat?.checkedAt === undefined ? observedAt : seat.checkedAt;
  if (![at,observedAt].every(t => Number.isSafeInteger(t) && t > 0 && t <= Date.now())) return observation('seat','unknown');
  const occupied = ['anyBusy','collabBusy','ptyClaudeBusy','desktopRunning','desktopStarting','strayClaudeRunning','localVmActive']
    .some(key => seat?.[key] === true) || [seat?.desktopPids,seat?.claudeCliPids].some(x => Array.isArray(x) && x.length);
  const idle = !seatBlock(seat) && (seat.ok === undefined || seat.ok === true);
  return observation('seat',occupied ? 'busy' : idle ? 'idle' : 'unknown', {}, Math.min(at,observedAt));
}

export function authorizationObservation(expected, remote) {
  const normalized = list => {
    if (!Array.isArray(list)) return null;
    const keys = new Set();
    const entries = [];
    for (const item of list) {
      if (!item || typeof item.path !== 'string' || !item.path.startsWith('/home/dev/win-mount/') ||
          item.path.slice(1).split('/').some(part => !part || part === '..' || part === '.') || keys.has(item.path) ||
          !['ro','rw'].includes(item.mode) || typeof item.localExec !== 'boolean' || (item.localExec && item.mode !== 'rw')) return null;
      keys.add(item.path);
      entries.push(JSON.stringify([item.path,item.mode,item.localExec]));
    }
    return JSON.stringify(entries.sort());
  };
  const a = normalized(expected), b = normalized(remote);
  if (!a || !b) return observation('authorization','unknown');
  return observation('authorization',a !== b ? 'mismatch' : expected.length ? 'matched' : 'none', {projectCount:expected.length});
}

export function computeObservation(st, {passive = false, previous} = {}) {
  const unknown = () => observation('compute','unknown');
  if (st?.ok !== true || st.unknown || st.resultUnknown || st.closing || st.configError || st.policyError ||
      !Array.isArray(st.jobs) || typeof st.enabled !== 'boolean') return unknown();
  let runningCount = 0;
  for (const job of st.jobs) {
    if (['pending','unconfirmed'].includes(job?.stopState)) return unknown();
    if (job?.status === 'running' && job.busy === true && !job.finishedAt) runningCount++;
    else if (!job || job.busy !== false || !Number.isSafeInteger(job.finishedAt) || job.finishedAt <= 0 || job.finishedAt > Date.now() ||
      !(['completed','failed'].includes(job.status) && job.stopState === null ||
        ['killed','timeout'].includes(job.status) && job.stopState === 'confirmed')) return unknown();
  }
  if (runningCount !== st.runningCount) return unknown();
  const info = {runningCount};
  if (runningCount) return observation('compute','busy',info);
  if (!st.enabled) return observation('compute','disabled',info);
  if (st.vpsMode === false || st.serverListening === false) return observation('compute','unavailable',info);
  const rt = st.remoteTools;
  const local = [st.ready,st.vpsMode,st.serverListening,st.tunnelProcAlive,st.tunnelUp,st.tokenSynced];
  // A passive sample can invalidate a live observation, but cannot mint or extend it.
  if (passive) {
    if (!local.every(v => v === true) || rt != null) return unknown();
    const prior = projectReadOnly({schema:1,compute:previous})?.compute;
    return prior?.state === 'ready' ? prior : unknown();
  }
  if (!['portUp','envOk','cliOk','mcpOk'].every(k => typeof rt?.[k] === 'boolean')) return unknown();
  const ready = [...local,rt.portUp,rt.envOk,rt.cliOk,rt.mcpOk];
  return ready.every(x => typeof x === 'boolean') ? observation('compute',ready.every(Boolean) ? 'ready' : 'unavailable',info) : unknown();
}

export function mountObservation(health, mode, now = Date.now()) {
  const at = health?.checkedAt;
  if (health?.connectionMatches !== true) return observation('mount','unknown',{},now);
  const fresh = Number.isSafeInteger(at) && at > 0 && at <= now && at + limit('mount') > now;
  const state = fresh && health.busy === false && health.unknown === false && health.mounted === true &&
    health.tunnelUp === true && health.remoteMounted === true && health.state === 'mounted' ? 'mounted' :
    fresh && health.busy === false && health.unknown === false && health.mounted === false &&
    health.tunnelUp === false && health.remoteMounted === false && health.state === 'standby' ? 'unmounted' : 'unknown';
  return observation('mount',state,{mode},fresh ? at : now);
}
