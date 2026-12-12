import fs from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';

// Only these symbols, bounded timings and timestamps can cross the diagnostic boundary.
const codes = new Set(['OK','VM_OFF','SSH_UNAVAILABLE','SSH_TIMEOUT','SSH_AUTH','SSH_HOST_KEY','PROBE_TIMEOUT','PROBE_INCOMPLETE','EGRESS_UNVERIFIED','ENV_REJECTED','CHECK_ERROR']);
const retention = 14 * 86400000;
const elapsed = value => Number.isFinite(value) ? Math.max(0, Math.min(600000, Math.round(value))) : null;
const flag = v => typeof v === 'boolean' ? v : null;
export function classifyProbe(s) {
  if (!s) return 'CHECK_ERROR';
  if (s.vmRunning === false) return 'VM_OFF';
  if (!s.sshReady) {
    if (s.sshFailure === 'auth') return 'SSH_AUTH';
    if (s.sshFailure === 'host-key') return 'SSH_HOST_KEY';
    return s.timedOut ? 'SSH_TIMEOUT' : 'SSH_UNAVAILABLE';
  }
  if (s.healthIssue === 'probe-incomplete') return s.timedOut ? 'PROBE_TIMEOUT' : 'PROBE_INCOMPLETE';
  if (!s.exitIp || s.healthIssue === 'egress-unverified') return 'EGRESS_UNVERIFIED';
  return s.safe === true ? 'OK' : 'ENV_REJECTED';
}
function clean(row) {
  if (!row || !codes.has(row.code) || !Number.isSafeInteger(row.at)) return null;
  return { at: row.at, code: row.code, ms: elapsed(row.ms), egressMs: elapsed(row.egressMs),
    ssh: flag(row.ssh), verified: flag(row.verified), loggedIn: flag(row.loggedIn) };
}
export function mountSummary(m) {
  const running = m?.running === true ? true : m?.state === 'stopped' && !m.unknown ? false : null;
  const standby = running && !m.unknown && m.keepMounted === false && m.tunnelUp === false;
  const fresh = running && !m.legacy && !m.unknown && !m.busy && !!m.instanceId && m.expiresAt > Date.now();
  return { running, tunnel: running ? flag(m.tunnelUp) : null, standby: !!standby,
    // Only the instance-bound remote check is evidence of a mount, not a local tunnel.
    mounted: fresh && m.state === 'mounted' && m.tunnelUp && m.remoteMounted === true && m.mounted === true
      ? true : fresh && m.remoteMounted === false ? false : null,
    compute: running ? flag(m.localExecReady) : null,
    version: running && /^\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(m.version) ? m.version : null };
}
export function createTimeline(dir, now = Date.now, scope = '') {
  const file = path.join(dir, `health-timeline-v1${scope ? '-'+scope : ''}.json`);
  let events = [], disk = true;
  const trim = list => {
    const t = now();
    return list.slice(-512).map(clean).filter(x => x && x.at <= t && x.at >= t-retention);
  };
  try {
    const stat = fs.lstatSync(file);
    if (stat.isFile() && stat.size <= 256*1024) events = trim(JSON.parse(fs.readFileSync(file,'utf8')));
    else disk = false;
  } catch (e) { if (e.code !== 'ENOENT') disk = false; }
  function record(st, ms) {
    const code = classifyProbe(st);
    events.push({ at: now(), code, ms, egressMs: st?.latencyMs, ssh: st?.sshReady,
      verified: st?.exitIp ? true : null, loggedIn: st?.claudeLoggedIn });
    events = trim(events);
    const tmp = `${file}.${randomUUID()}.tmp`;
    try {
      fs.writeFileSync(tmp, JSON.stringify(events), {flag:'wx',mode:0o600});
      fs.renameSync(tmp,file); disk = true;
    } catch { disk=false; try { fs.unlinkSync(tmp); } catch {} }
  }
  function snapshot() {
    const rows = trim(events);
    const good = rows.findLastIndex(x => x.code === 'OK');
    return { disk, events:rows, lastSuccess:rows[good]?.at ?? null, firstFailure:rows[good+1] ?? null };
  }
  return {record,snapshot};
}

// Single optional check per host/IP; failures never hold up the main status or grant launch permission.
export function optionalScore() {
  let entry;
  return (host, ip, fetchScore) => {
    if (!ip || !/^(?:\d{1,3}\.){3}\d{1,3}$/.test(ip)) return '';
    if (entry?.host === host && entry.ip === ip && Date.now()-entry.at < 300000) return entry.value;
    const current = entry = { host, ip, at:Date.now(), value:'' };
    Promise.resolve().then(fetchScore).then(r => {
      const value = r?.stdout?.trim();
      if (r?.ok && /^\d{1,3}$/.test(value) && Number(value)<=100) current.value=value;
    }).catch(()=>{});
    return '';
  };
}
