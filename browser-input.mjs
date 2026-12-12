import { readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

const src = readFileSync(new URL('./browser-input.py', import.meta.url)).toString('base64');
// Static program only; no input or credentials in the command line. Shares the existing browser SSH transport.
export const browserInputCommand = `python3 -I -u -c "import base64;exec(compile(base64.b64decode('${src}'),'<browser-input>','exec'))"`;
export function attachBrowserInput(proc) {
  let ready=false, closed=false, seq=0, pending=null;
  function finish(ok) {
    if (!pending) return;
    const p=pending; pending=null; clearTimeout(p.timer); p.resolve(ok);
  }
  function lost() { closed=true; ready=false; finish(false); }
  const lines=createInterface({input:proc.stdout,crlfDelay:Infinity});
  lines.on('line',line=>{
    let m; try { m=JSON.parse(line); } catch { lost(); return; }
    if (closed) return;
    if (!ready && m?.ready===1) { ready=true; return; }
    if (!pending || m?.id!==pending.id || typeof m.ok!=='boolean') { lost(); return; }
    finish(m.ok);
  });
  lines.on('close',lost);proc.once('error',lost);proc.once('close',lost);proc.stdin.on('error',lost);
  return { paste(text,submit) {
    if (!ready || closed || pending || !proc.stdin.writable) return Promise.resolve(false);
    const id=++seq;
    return new Promise(resolve=>{
      // Delivery is ambiguous on timeout. Never replay an input, particularly one followed by Enter.
      pending={id,resolve,timer:setTimeout(lost,6500)};
      proc.stdin.write(JSON.stringify({id,text,submit})+'\n',err=>{if(err)lost();});
    });
  }};
}
