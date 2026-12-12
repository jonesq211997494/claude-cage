import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { seatBlock } from './public/account-flow.mjs';

// Private, process-local comparison only. Never serialize the key into health or logs.
export function connectionKey(c) {
  if (!['vps','vmware'].includes(c?.connectionMode)) return null;
  if (c.sshPort !== undefined && typeof c.sshPort !== 'number' &&
      !(typeof c.sshPort === 'string' && /^\d{1,5}$/.test(c.sshPort))) return null;
  const port = Number(c.sshPort ?? 22);
  if (!Number.isInteger(port) || port < 1 || port > 65535 ||
      ![c.vmIp,c.vmUser,c.sshKey,c.vmxPath,c.vmrunExe].every(v => v === undefined || (typeof v === 'string' && !/[\x00-\x1f]/.test(v)))) return null;
  if (c.vmIp !== undefined && !/^[a-zA-Z0-9][a-zA-Z0-9.:-]*$/.test(c.vmIp)) return null;
  if (c.vmUser !== undefined && !/^[a-zA-Z_][a-zA-Z0-9_.-]*$/.test(c.vmUser)) return null;
  if (c.connectionMode === 'vps' && (c.vmUser !== 'dev' || !c.vmIp || !c.sshKey?.trim())) return null;
  const identity=[c.connectionMode,c.vmIp,port,c.vmUser,c.sshKey,c.vmxPath,c.vmrunExe];
  // Keep pre-existing partitions for installations without a secondary VM.
  if (c.localVmIp || c.localVmKey || c.localVmUser) {
    if (typeof c.localVmIp!=='string' || !/^[a-zA-Z0-9][a-zA-Z0-9.:-]*$/.test(c.localVmIp) ||
        typeof c.localVmKey!=='string' || !path.isAbsolute(c.localVmKey) || /[\x00-\x1f]/.test(c.localVmKey) ||
        (c.localVmUser!==undefined && (typeof c.localVmUser!=='string' || !/^[a-zA-Z_][a-zA-Z0-9_.-]*$/.test(c.localVmUser)))) return null;
    identity.push(c.localVmIp,c.localVmKey,c.localVmUser || 'dev');
  }
  return JSON.stringify(identity);
}

// Preference-only updates may omit connection fields. A mode switch must
// supply its own endpoint; never borrow the previous mode's host, port or key.
export function connectionUpdate(current, body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  const next = {};
  for (const key of ['connectionMode','vmIp','sshPort','vmUser','sshKey','vmxPath','vmrunExe']) {
    next[key] = Object.hasOwn(body, key) ? body[key] : current[key];
  }
  if (next.connectionMode !== current.connectionMode) {
    if (!['vmIp','sshPort','sshKey'].every(k => Object.hasOwn(body,k))) return null;
    // The UI has no user selector. The controlled remote entry is dev only.
    if (next.connectionMode === 'vps' && !Object.hasOwn(body,'vmUser')) next.vmUser = 'dev';
  }
  if (!connectionKey(next)) return null;
  next.sshPort = Number(next.sshPort ?? 22);
  return next;
}

export function readSettings(file) {
  try { return fs.readFileSync(file, 'utf8'); }
  catch (e) { if (e.code === 'ENOENT') return null; throw e; }
}

// Validate saved identity before adding UI defaults. In particular, never borrow
// the VM's host, user or key to complete an incomplete VPS configuration.
export function parseConnection(bytes) {
  const config = JSON.parse(bytes.replace(/^﻿/, ''));
  if (!connectionKey(config)) throw new Error('无效连接配置');
  return config;
}

export function pinConnection(file) {
  const read = () => {
    try { return parseConnection(readSettings(file)); } catch { return null; }
  };
  const config = Object.freeze(read() ?? {});
  const key = connectionKey(config);
  return { config, matches: () => key !== null && key === connectionKey(read()) };
}

export function atomicSettings(file, expected, next) {
  const tmp = file + '.' + randomUUID() + '.tmp';
  const bytes = JSON.stringify(next, null, 2) + '\n';
  try {
    fs.writeFileSync(tmp, bytes, { flag:'wx', mode:0o600, flush:true });
    if (readSettings(file) !== expected) throw new Error('设置已被其他进程修改，请重新打开 Cage 后核对');
    fs.renameSync(tmp, file);
    return bytes;
  } finally { try { fs.unlinkSync(tmp); } catch {} }
}

// Same exclusive file as the client's boot path. Never remove someone else's lock.
export async function withSettingsLock(dir, name, work) {
  const file = path.join(dir, name);
  const owner = randomUUID();
  fs.writeFileSync(file, owner, {flag:'wx', mode:0o600});
  try { return await work(); }
  finally { if (readSettings(file) === owner) fs.unlinkSync(file); }
}

export function policyCompatible(st) {
  return st?.ok === true && st.running === true && !st.legacy && st.execPolicy === 1 &&
    st.connectionMatches === true && typeof st.instanceId === 'string' && !!st.instanceId.trim() &&
    Number.isSafeInteger(st.expiresAt) && st.expiresAt > Date.now() && st.expiresAt <= Date.now() + 75000;
}

export function emptyMappings(dir) {
  try {
    return ['live-mounts.json','collab-projects.json'].every(name => {
      const bytes = readSettings(path.join(dir,name));
      if (bytes === null) return true;
      const list = JSON.parse(bytes.replace(/^﻿/,''));
      return Array.isArray(list) && list.length === 0;
    });
  } catch { return false; }
}

// The caller holds the boot lock and closes admission before committing.
export async function canChangeConnection({ busy, readDaemon, readSeat, initial }) {
  try {
    if (busy()) return false;
    const st = await readDaemon();
    if (busy() || st?.canStart !== true || st.running !== false ||
        !(st.state === 'stopped' && !st.unknown || st.absent === true)) return false;
    if (!initial) {
      const seat = await readSeat();
      if (seatBlock(seat) || (seat.ok !== undefined && seat.ok !== true)) return false;
    }
    return !busy();
  } catch { return false; }
}
