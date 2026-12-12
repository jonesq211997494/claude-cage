// Operator CLI for managing Cage-Claude Collab allowlist (ro/rw), inspecting remote seat/session status,
// managing Windows local binding slots, controlling the background mount daemon, and resolving unknown turns.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { listBindings, resetBinding } from './identity.mjs';
import { ensureMountDaemon, getMountDaemonStatus, stopMountDaemon } from '../mount-client.mjs';
import { pinConnection, readSettings } from '../connection-policy.mjs';
import { getProjectExecPolicy, planProjectExec, setProjectExecDenied, effectiveProjects } from '../local-exec-bridge.mjs';
import { parseMounts, parseProjects, withProjectUpdate, commitProjects } from './project-policy.mjs';
import { findLiveMount } from './cage-acp.mjs';

const base = process.env.CAGE_APP_DATA_DIR || path.join(process.env.LOCALAPPDATA, 'ClaudeCage');
const localAllowFile = path.join(base, 'collab-projects.json');
const bindingsDir = path.join(base, 'collab-bindings');
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const connection = pinConnection(path.join(base,'app-config.json'));

function normalizeRemoteAllowlist(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const item of raw) {
    if (typeof item === 'string' && item) out.push({ path: item, mode: 'ro', localExec: false });
    else if (item && typeof item.path === 'string' && item.path) {
      const mode = item.mode === 'rw' ? 'rw' : 'ro';
      out.push({ path: item.path, mode, localExec: Boolean(mode === 'rw' && item.localExec === true) });
    }
  }
  return out;
}

function getSshTarget() {
  if (!connection.matches()) throw Error('连接已变化');
  const cfg = connection.config;
  if (!cfg || cfg.connectionMode !== 'vps' || cfg.vmUser !== 'dev' || !cfg.vmIp || !cfg.sshKey) {
    throw new Error('ClaudeCage VPS 配置不可用');
  }
  const ssh = process.platform === 'win32' ? path.join(process.env.SystemRoot, 'System32', 'OpenSSH', 'ssh.exe') : '/usr/bin/ssh';
  const args = [
    '-T', '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes', '-o', 'UpdateHostKeys=no',
    '-o', 'ClearAllForwardings=yes', '-o', 'ForwardAgent=no', '-o', 'IdentitiesOnly=yes',
    '-o', 'ConnectTimeout=8', '-i', cfg.sshKey, '-p', String(cfg.sshPort || 22),
    `dev@${cfg.vmIp}`,
  ];
  return { ssh, args };
}

function sshRun(remoteCmd, stdinText) {
  const { ssh, args } = getSshTarget();
  return execFileSync(ssh, [...args, remoteCmd], {
    input: stdinText,
    encoding: 'utf8',
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
}

function syncRemoteAllowlist(entries) {
  const mounts = parseMounts(readSettings(path.join(base,'live-mounts.json')));
  const remoteEntries = [];
  for (const ent of entries) {
    const real = fs.realpathSync.native(ent.path);
    const mountMatch = findLiveMount(mounts, real);
    if (!mountMatch) throw new Error(`目录未在 live-mounts.json 中唯一挂载：${real}`);
    if (ent.mode === 'rw' && mountMatch.mount.readOnly) {
      throw new Error(`挂载目录「${mountMatch.mount.name}」当前为只读挂载，无法授权 rw 模式`);
    }
    const mode = ent.mode === 'rw' ? 'rw' : 'ro';
    const localExec = Boolean(mode === 'rw' && ent.localExec === true);
    remoteEntries.push({ path: mountMatch.remoteRoot, mode, localExec });
  }
  const payload = JSON.stringify(remoteEntries, null, 2) + '\n';
  sshRun('sudo -n mkdir -p /etc/claude-cage && sudo -n tee /etc/claude-cage/collab-projects.json >/dev/null && sudo -n chown root:root /etc/claude-cage/collab-projects.json && sudo -n chmod 0644 /etc/claude-cage/collab-projects.json', payload);
  return remoteEntries;
}

const [cmd, ...rest] = process.argv.slice(2);
if (cmd === 'status') {
  const sid = rest[0];
  if (sid && !UUID_RE.test(sid)) throw new Error('无效的 session-uuid');
  const localAllowed = effectiveProjects(parseProjects(readSettings(localAllowFile)),getProjectExecPolicy(base));
  const seat = JSON.parse(sshRun('/usr/local/libexec/claude-cage-seat status'));
  const sessions = JSON.parse(sshRun(`/usr/local/libexec/claude-cage-collab --status${sid ? ' ' + sid : ''}`));
  const remoteAllowed = normalizeRemoteAllowlist(JSON.parse(sshRun('cat /etc/claude-cage/collab-projects.json 2>/dev/null || echo "[]"')));
  const mountDaemon = await getMountDaemonStatus();
  const bindings = listBindings(bindingsDir);
  console.log(JSON.stringify({ localAllowed, remoteAllowed, mountDaemon, seat, bindings, ...sessions }, null, 2));
} else if (cmd === 'allow' || cmd === 'revoke') {
  const dir = rest[0];
  const modeIdx = rest.indexOf('--mode');
  const mode = modeIdx >= 0 ? rest[modeIdx + 1] : 'ro';
  const localExec = rest.includes('--local-exec') && !rest.includes('--no-local-exec');
  if (!['ro','rw'].includes(mode) || (localExec && mode !== 'rw')) throw Error('授权参数无效');
  if (!dir || !path.isAbsolute(dir) || (cmd === 'allow' && !fs.statSync(dir).isDirectory())) throw Error('请提供绝对目录路径');
  const canonical = p => fs.existsSync(p) ? fs.realpathSync.native(p) : path.resolve(p);
  const project = canonical(dir);
  const current = () => connection.matches() && connection.config.connectionMode === 'vps';
  const result = await withProjectUpdate(base,current,async (entries,expected) => {
    const matches = e => path.relative(canonical(e.path),project) === '';
    const list = entries.filter(e => !matches(e));
    const plan = cmd === 'allow' ? planProjectExec(getProjectExecPolicy(base),project,entries.find(matches),{mode,localExec})
      : {blockBeforeSync:true,grant:false};
    if (plan.blockBeforeSync) setProjectExecDenied(base,project,true);
    if (cmd === 'allow') list.push({path:project,mode,localExec:plan.localExec});
    return commitProjects({base,current,list,expected,project,grant:plan.grant,
      readDaemon:getMountDaemonStatus,syncRemote:syncRemoteAllowlist});
  });
  console.log(JSON.stringify({ok:true,...result},null,2));
} else if (cmd === 'bindings') {
  console.log(JSON.stringify({ bindings: listBindings(bindingsDir) }, null, 2));
} else if (cmd === 'unbind') {
  const target = rest[0];
  if (!target) throw new Error('用法：node cage-collab-ctl.mjs unbind <绑定键|session-uuid>');
  console.log(JSON.stringify(resetBinding(bindingsDir, target), null, 2));
} else if (cmd === 'resolve') {
  const [sessionId, action, flag] = rest;
  if (!sessionId || !UUID_RE.test(sessionId) || !['accept', 'reset'].includes(action)) {
    throw new Error('用法：node cage-collab-ctl.mjs resolve <session-uuid> <accept|reset> [--force]');
  }
  const extra = flag === '--force' ? ' --force' : '';
  console.log(sshRun(`/usr/local/libexec/claude-cage-collab --resolve ${sessionId} --action ${action}${extra}`));
} else if (cmd === 'mount-daemon') {
  const act = rest[0] || 'status';
  if (act === 'status') console.log(JSON.stringify(await getMountDaemonStatus({ live: true }), null, 2));
  else if (act === 'start') console.log(JSON.stringify(await ensureMountDaemon({ ensureMounted: true, reuse: true }), null, 2));
  else if (act === 'remount') console.log(JSON.stringify(await ensureMountDaemon({ ensureMounted: true, reuse: false }), null, 2));
  else if (act === 'stop') console.log(JSON.stringify(await stopMountDaemon({ force: rest.includes('--force') }), null, 2));
  else throw new Error('用法：node cage-collab-ctl.mjs mount-daemon <status|start|remount|stop> [--force]');
} else {
  console.log([
    '用法：',
    '  node cage-collab-ctl.mjs status [session-uuid]',
    '  node cage-collab-ctl.mjs allow <Windows已挂载项目绝对路径> [--mode ro|rw] [--local-exec]',
    '  node cage-collab-ctl.mjs revoke <Windows项目路径>',
    '  node cage-collab-ctl.mjs bindings',
    '  node cage-collab-ctl.mjs unbind <绑定键|session-uuid>',
    '  node cage-collab-ctl.mjs resolve <session-uuid> <accept|reset> [--force]',
    '  node cage-collab-ctl.mjs mount-daemon <status|start|remount|stop> [--force]',
  ].join('\n'));
}
