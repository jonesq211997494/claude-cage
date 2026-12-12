import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

// No extra listener or deployed daemon. SSH's stdin closes when this controller exits.
const source = readFileSync(new URL('./cage-file-reader.py', import.meta.url)).toString('base64');
const command = `python3 -I -u -c "import base64;exec(compile(base64.b64decode('${source}'),'<cage-reader>','exec'))"`;
const OPS = new Set(['list', 'file', 'mount']);
export function createFileChannel(getArgs) {
  let current = null, seq = 0;
  function close(session = current, reason = '只读连接已关闭') {
    if (!session || session.closed) return;
    session.closed = true;
    if (session === current) current = null;
    clearTimeout(session.idle);
    for (const r of session.pending.values()) { clearTimeout(r.timer); r.reject(new Error(reason)); }
    session.pending.clear();
    session.proc.stdin.destroy(); session.proc.kill();
  }
  function open() {
    const proc = spawn('ssh', ['-T', '-o', 'ClearAllForwardings=yes', ...getArgs(), command], {windowsHide:true, stdio:['pipe','pipe','ignore']});
    const s = {proc, pending:new Map(), idle:null, closed:false};
    current = s;
    const lost = () => close(s, '只读 SSH 连接中断，请重试');
    proc.on('error', lost); proc.on('close', lost); proc.stdin.on('error', lost);
    const lines = createInterface({input:proc.stdout, crlfDelay:Infinity});
    lines.on('line', line => {
      if (s.closed) return;
      let msg; try { msg = JSON.parse(line); } catch { close(s, '只读 SSH 响应无效'); return; }
      const r = s.pending.get(msg.id);
      if (!r || !msg.data || typeof msg.data !== 'object') { close(s, '只读 SSH 响应不匹配'); return; }
      clearTimeout(r.timer); s.pending.delete(msg.id); r.resolve(msg.data);
      if (!s.pending.size) s.idle = setTimeout(() => close(s), 120000).unref();
    });
    return s;
  }
  function read(op, path = '') {
    if (!OPS.has(op)) return Promise.reject(new Error('未知的只读操作'));
    const s = current || open();
    if (s.pending.size >= 12) return Promise.reject(new Error('文件面板忙，请稍后重试'));
    clearTimeout(s.idle);
    const id = ++seq;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => close(s, '只读 SSH 操作超时，请重试'), 15000);
      s.pending.set(id, {resolve,reject,timer});
      s.proc.stdin.write(JSON.stringify({id,op,path}) + '\n');
    });
  }
  return {read, close:() => close()};
}
