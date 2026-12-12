// Local half of a two-phase handoff. SSH runs one fixed root-installed helper or nothing.
// Never send a prompt while probing, acquiring a seat, or verifying the launch gate.
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import path from 'node:path';
import { PreLaunchFailure, TurnFailure } from './acp-server.mjs';

const helper = '/usr/local/libexec/claude-cage-collab';
const command = `test -x ${helper} && exec ${helper} --stdio-v1`;
const blocked = {
  busy: 'Cage 有其他会话在使用；未接管',
  gate: '启动门禁拒绝或超时',
  mount: '项目挂载未核实',
  auth: '云端 Claude CLI 未登录，请先在 Cage 终端登录后重试',
  readonly: '远端项目仅授权只读，拒绝写入模式',
  local_exec_denied: '远端项目未授权本机算力执行，或本机算力反向隧道未开启',
  lost: '原会话不存在，不会另开',
  unbound: '远端未绑定此项目',
  unknown: '上一轮结果未确认，请先人工核对',
};

const busyByHolder = {
  collab: '另一个协同任务正在使用云端 Claude 席位',
  pty: 'Claude Cage 终端会话正在占用云端席位，请先关闭/结束终端会话后再试',
  desktop: 'Claude Desktop 桌面版正在运行并占用云端席位，请先停止桌面版后再试',
  'local-vm': '本地 VM 隔离模式正在运行，禁止并发使用云端 Claude',
};

export class SeatBusyError extends PreLaunchFailure {
  constructor(holder = 'unknown', message = blocked.busy) {
    super(message);
    this.name = 'SeatBusyError';
    this.holder = typeof holder === 'string' && holder ? holder : 'unknown';
  }
}

export function sshTransport(cfg, root, { spawnImpl = spawn } = {}) {
  if (cfg.connectionMode !== 'vps' || cfg.vmUser !== 'dev' || !/^[a-zA-Z0-9][a-zA-Z0-9.:-]*$/.test(cfg.vmIp) || !cfg.sshKey || !Number.isInteger(+(cfg.sshPort || 22)) || +(cfg.sshPort || 22) < 1 || +(cfg.sshPort || 22) > 65535) {
    throw Error('Cage VPS 配置不可用');
  }
  const args = [
    '-T', '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes', '-o', 'UpdateHostKeys=no',
    '-o', 'ClearAllForwardings=yes', '-o', 'ForwardAgent=no', '-o', 'IdentitiesOnly=yes',
    '-o', 'ConnectTimeout=6', '-o', 'ServerAliveInterval=10', '-o', 'ServerAliveCountMax=2',
    '-i', cfg.sshKey, '-p', String(cfg.sshPort || 22), `dev@${cfg.vmIp}`, command,
  ];
  return async ({ sessionId, resume, mode = 'ro', localExec = false, model, effort, prompt, images, signal, event, onLaunched, beforePrompt }) => {
    if (signal?.aborted) throw new PreLaunchFailure('已取消');
    const wantMode = mode === 'rw' ? 'rw' : 'ro';
    if (typeof localExec !== 'boolean' || (localExec && wantMode !== 'rw')) throw new PreLaunchFailure('执行权限参数无效');
    const wantLocalExec = localExec;
    const ssh = process.platform === 'win32' ? path.join(process.env.SystemRoot, 'System32', 'OpenSSH', 'ssh.exe') : '/usr/bin/ssh';
    const child = spawnImpl(ssh, args, { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
    const exit = new Promise(resolve => { child.once('error', () => resolve(-1)); child.once('close', resolve); });
    child.stdin.on('error', () => {});
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
    const stop = () => { child.stdin.destroy(); child.kill(); };
    signal?.addEventListener('abort', stop, { once: true });
    let sent = false, complete = false;
    const timer = setTimeout(stop, 35000).unref();
    const send = m => child.stdin.write(JSON.stringify(m) + '\n');
    const fail = msg => { throw sent ? new TurnFailure(msg) : new PreLaunchFailure(msg); };
    try {
      send({
        op: 'acquire',
        v: 1,
        project: root,
        sessionId,
        resume,
        mode: wantMode,
        localExec: wantLocalExec,
        ...(model ? { model } : {}),
        ...(effort ? { effort } : {}),
      });
      for await (const line of lines) {
        if (signal?.aborted) {
          if (!sent) throw new PreLaunchFailure('已取消');
          signal.throwIfAborted();
        }
        const packet = JSON.parse(line);
        if (packet.type === 'blocked') {
          if (packet.reason === 'busy' && !sent) {
            const holder = typeof packet.holder === 'string' && packet.holder ? packet.holder : 'unknown';
            throw new SeatBusyError(holder, busyByHolder[holder] || blocked.busy);
          }
          fail(blocked[packet.reason] || '远端拒绝交接');
        }
        if (packet.sessionId !== sessionId || complete) fail('会话交接协议不匹配');
        if (!sent) {
          const remoteMode = packet.mode;
          const remoteLocalExec = packet.localExec;
          if (
            packet.type !== 'ready' ||
            packet.v !== 1 ||
            packet.project !== root ||
            packet.resume !== resume ||
            remoteMode !== wantMode ||
            remoteLocalExec !== wantLocalExec
          ) {
            fail('未收到受控入口的放行确认');
          }
          if (beforePrompt) await beforePrompt();
          if (signal?.aborted || child.killed || child.stdin.destroyed) fail('交接已取消');
          clearTimeout(timer);
          onLaunched?.();
          sent = true;
          const promptPacket = { op: 'prompt', sessionId, text: prompt };
          if (Array.isArray(images) && images.length > 0) {
            promptPacket.images = images;
          }
          send(promptPacket);
        } else if (packet.type === 'event') {
          event(packet.event);
        } else if (packet.type === 'done') {
          complete = true;
          child.stdin.end();
        } else {
          fail('未知交接状态');
        }
      }
      if (signal?.aborted) {
        if (!sent) throw new PreLaunchFailure('已取消');
        signal.throwIfAborted();
      }
      if (await exit !== 0 || !complete) fail(sent ? '远端结果未确认，不会重发' : '受控入口不可用；未发送任务');
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', stop);
      lines.close();
      stop();
      await exit;
    }
  };
}
