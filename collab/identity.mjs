// Only identifiers go on disk, not prompts, tool output or credentials. One slot per group/seat/root.
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, unlinkSync, writeFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';

const HEX64 = /^[a-f0-9]{64}$/i;
const UUID = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i;

function safeReadJson(p) {
  try { return JSON.parse(readFileSync(p, 'utf8')); } catch { return null; }
}

export function identityStore(dir, project, remoteRoot) {
  const slotInfo = meta => {
    const group = meta?.['cage/group'], member = meta?.['cage/member'];
    if (![group, member].every(x => typeof x === 'string' && x.length > 0 && x.length <= 256)) {
      throw Error('需要支持固定成员的 AgentCollab 项目组；不会启动远端');
    }
    const realProject = realpathSync.native(project);
    const key = createHash('sha256').update(JSON.stringify([group, member, realProject, remoteRoot])).digest('hex');
    return { key, group, member, project: realProject, remoteRoot, base: join(dir, key) };
  };
  const identify = ({ meta, resume, requested }) => {
    const info = slotInfo(meta);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const slot = `${info.base}.id`;
    if (resume) {
      let stored; try { stored = readFileSync(slot, 'utf8').trim(); } catch { throw Error('成员绑定丢失；不会另开会话'); }
      if (stored !== requested) throw Error('会话不属于此项目成员');
      return stored;
    }
    const sid = randomUUID();
    try { writeFileSync(slot, sid, { flag: 'wx', mode: 0o600 }); }
    catch { throw Error('无法新建成员绑定（可能已有会话）；不会覆盖或重发'); }
    try {
      writeFileSync(`${info.base}.meta.json`, JSON.stringify({
        key: info.key,
        group: info.group,
        member: info.member,
        project: info.project,
        remoteRoot: info.remoteRoot,
        sessionId: sid,
        createdAt: new Date().toISOString(),
      }, null, 2), { flag: 'w', mode: 0o600 });
    } catch {}
    return sid;
  };
  identify.isLaunched = meta => existsSync(`${slotInfo(meta).base}.launched`);
  identify.markLaunched = meta => {
    const info = slotInfo(meta);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(`${info.base}.launched`, '1', { flag: 'w', mode: 0o600 });
    const metaPath = `${info.base}.meta.json`;
    const cur = safeReadJson(metaPath);
    if (cur && !cur.launchedAt) {
      try {
        writeFileSync(metaPath, JSON.stringify({ ...cur, launchedAt: new Date().toISOString() }, null, 2), { flag: 'w', mode: 0o600 });
      } catch {}
    }
  };
  return identify;
}

export function listBindings(dir) {
  if (!dir || !existsSync(dir)) return [];
  const out = [];
  for (const name of readdirSync(dir)) {
    if (!name.endsWith('.id')) continue;
    const key = name.slice(0, -3);
    if (!HEX64.test(key)) continue;
    let sessionId = '';
    try { sessionId = readFileSync(join(dir, name), 'utf8').trim(); } catch { continue; }
    const meta = safeReadJson(join(dir, `${key}.meta.json`)) || {};
    out.push({
      key,
      sessionId,
      launched: existsSync(join(dir, `${key}.launched`)),
      group: meta.group || '',
      member: meta.member || '',
      project: meta.project || '',
      remoteRoot: meta.remoteRoot || '',
      createdAt: meta.createdAt || null,
      launchedAt: meta.launchedAt || null,
    });
  }
  return out.sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
}

export function resetBinding(dir, target) {
  if (typeof target !== 'string' || !target.trim()) throw Error('请指定绑定键或会话 UUID');
  const t = target.trim();
  const bindings = listBindings(dir);
  let hit;
  if (HEX64.test(t)) hit = bindings.find(b => b.key.toLowerCase() === t.toLowerCase());
  else if (UUID.test(t)) hit = bindings.find(b => b.sessionId.toLowerCase() === t.toLowerCase());
  else throw Error('无效的绑定键或会话 UUID');
  if (!hit) throw Error(`未找到对应的本地绑定槽位：${t}`);
  for (const suffix of ['.id', '.launched', '.meta.json']) {
    const f = join(dir, `${hit.key}${suffix}`);
    try { if (existsSync(f)) unlinkSync(f); } catch {}
  }
  return { removed: true, key: hit.key, sessionId: hit.sessionId, group: hit.group, member: hit.member, project: hit.project };
}
