// Shared local policy for UI, operator CLI and ACP. No transport or automatic grants.
import {checkApproval} from '../devices.mjs';
import fs from 'node:fs';
import path from 'node:path';
import {atomicSettings, readSettings, withSettingsLock, policyCompatible} from '../connection-policy.mjs';
import {effectiveProjects, getProjectExecPolicy, setProjectExecDenied} from '../local-exec-bridge.mjs';
import {writeCollabStateSnapshot} from './cage-auth-probe.mjs';
import {observation} from './read-only.mjs';

export function parseProjects(bytes) {
  const raw = bytes === null ? [] : JSON.parse(bytes.replace(/^﻿/,''));
  if (!Array.isArray(raw)) throw Error('项目授权格式无效');
  const seen = new Set();
  return raw.map(item => {
    const entry = typeof item === 'string' ? {path:item,mode:'ro'} : item;
    if (typeof entry?.path !== 'string' || !path.isAbsolute(entry.path) || entry.path.includes('\0') ||
        !['ro','rw'].includes(entry.mode) || (entry.localExec !== undefined && typeof entry.localExec !== 'boolean') ||
        (entry.localExec && entry.mode !== 'rw')) throw Error('项目授权不完整');
    const absolute = path.resolve(entry.path);
    const key = process.platform === 'win32' ? absolute.toLowerCase() : absolute;
    if (seen.has(key)) throw Error('项目授权重复');
    seen.add(key);
    return {path:absolute,mode:entry.mode,localExec:entry.localExec === true};
  });
}

export function parseMounts(bytes) {
  const raw = bytes === null ? [] : JSON.parse(bytes.replace(/^﻿/,''));
  if (!Array.isArray(raw)) throw Error('挂载格式无效');
  const names = new Set();
  for (const m of raw) {
    if (typeof m?.name !== 'string' || !m.name || ['.','..'].includes(m.name) || /[/\\\p{Cc}\p{Cf}]/u.test(m.name) ||
        typeof m.localPath !== 'string' || !path.isAbsolute(m.localPath) || m.localPath.includes('\0') ||
        typeof m.readOnly !== 'boolean' || names.has(m.name.toLowerCase())) throw Error('挂载映射不完整或重复');
    names.add(m.name.toLowerCase());
  }
  return raw;
}

export function withProjectUpdate(base, current, work) {
  return withSettingsLock(base,'collab-projects.lock',async () => {
    if (!current()) throw Error('连接已变化');
    writeCollabStateSnapshot(base,{readOnly:{schema:1,authorization:observation('authorization','unknown')}});
    const expected = readSettings(path.join(base,'collab-projects.json'));
    return work(parseProjects(expected),expected);
  });
}

// Caller holds collab-projects.lock. Keep the map stable during both writes, even
// when the UI and operator CLI run in different processes. Never replay a lost ack.
export function commitProjects({base,current,list,expected,project,grant,approved,readDaemon,syncRemote}) {
  return withSettingsLock(base,'live-mounts.lock',async () => {
    const file = path.join(base,'collab-projects.json');
    const mappings = path.join(base,'live-mounts.json');
    const bytes = readSettings(mappings);
    parseMounts(bytes);
    const policy = getProjectExecPolicy(base);
    const effective = effectiveProjects(list,policy,grant ? project : null);
    parseProjects(JSON.stringify(effective));
    const before=parseProjects(expected);
    for (const item of effective) {
      if (item.localExec && !before.some(e=>e.localExec && path.relative(item.path,e.path)==='') &&
          !(grant && path.relative(item.path,project)==='')) throw Error('未明确授予新增算力权限');
    }
    function check(st,owner) {
      if (grant) checkApproval(base,project,approved);
      if (!current() || !policyCompatible(st) || st.busy !== false || (owner && owner !== st.instanceId) ||
          readSettings(file) !== expected || readSettings(mappings) !== bytes ||
          JSON.stringify(policy) !== JSON.stringify(getProjectExecPolicy(base))) {
        throw Error('无法确认同一后台、连接、挂载或授权策略；请核对双端权限');
      }
    }
    const st = await readDaemon();
    check(st);
    const remoteAllowed = await syncRemote(effective);
    check(await readDaemon(),st.instanceId);
    atomicSettings(file,expected,effective);
    if (grant && effective.some(e => e.localExec && path.relative(project,e.path) === '')) setProjectExecDenied(base,project,false);
    return {localAllowed:effective,remoteAllowed};
  });
}
