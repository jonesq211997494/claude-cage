// Compare the configured Windows -> Cage VPS path on different access networks.
// This opens one ordinary authenticated connection; it does not start the browser,
// contact a test site, use the Taiwan subscription or change routes/host keys.
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { performance } from 'node:perf_hooks';

const cfg = JSON.parse(fs.readFileSync(path.join(process.env.LOCALAPPDATA, 'ClaudeCage', 'app-config.json'), 'utf8').replace(/^﻿/, ''));
if (cfg.connectionMode !== 'vps' || !cfg.sshKey || !cfg.vmIp || !cfg.vmUser) throw Error('VPS connection is not configured');
const trials = 24;
const remote = `import sys,base64,os
payload=base64.b64encode(os.urandom(12288))
print('READY',flush=True)
for request in sys.stdin.buffer:
 tag,kind=request.strip().split()
 if kind not in (b'small',b'frame'): break
 sys.stdout.buffer.write(tag+b' '+(payload if kind==b'frame' else b'.')+b'\\n');sys.stdout.buffer.flush()`;
const cmd = `python3 -I -u -c "import base64;exec(base64.b64decode('${Buffer.from(remote).toString('base64')}'))"`;
const t0 = performance.now();
const ssh = spawn('ssh', ['-T','-o','BatchMode=yes','-o','StrictHostKeyChecking=yes','-o','UpdateHostKeys=no','-o','ClearAllForwardings=yes','-o','Compression=no','-o','ConnectTimeout=6','-i',cfg.sshKey,'-p',String(cfg.sshPort||22),`${cfg.vmUser}@${cfg.vmIp}`,cmd],{windowsHide:true,stdio:['pipe','pipe','pipe']});
// Classify common SSH errors without printing hostnames, addresses or local key paths.
let failure = '';
ssh.stderr.setEncoding('utf8');
ssh.stderr.on('data', msg=>{
  if (/timed out/i.test(msg)) failure='connection timed out';
  else if (/connection reset|connection closed/i.test(msg)) failure='connection reset or closed';
  else if (/connection refused/i.test(msg)) failure='connection refused';
  else if (/host key verification failed|host identification has changed/i.test(msg)) failure='host key verification failed';
  else if (/permission denied/i.test(msg)) failure='authentication rejected';
});
const lines = createInterface({input:ssh.stdout,crlfDelay:Infinity});
const iter = lines[Symbol.asyncIterator]();
const socketError = new Promise((_,reject)=>{ssh.once('error',reject);ssh.stdin.on('error',reject);});
const next = async ms=>{
  let timer;
  try {
    const r = await Promise.race([iter.next(),socketError,new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error('timeout waiting for SSH response')),ms);})]);
    if(r.done) throw Error(failure || 'SSH closed before a complete response');
    return r.value;
  } finally { clearTimeout(timer); }
};
const groups={small:[],frame:[]};
const summarize=a=>{const s=[...a].sort((x,y)=>x-y),q=f=>s[Math.ceil(f*s.length)-1];return s.length ? `n=${s.length} median=${Math.round((s[(s.length-1)>>1]+s[s.length>>1])/2)}ms p90=${Math.round(q(.90))}ms max=${Math.round(s.at(-1))}ms`:'no samples';};
try {
  if(await next(12000)!=='READY') throw Error('unexpected SSH greeting');
  console.log(`Cold SSH + helper start: ${Math.round(performance.now()-t0)}ms (not interaction RTT)`);
  let id=0;
  for(let round=0;round<trials;round++){
    for(const kind of (round%2?['frame','small']:['small','frame'])){
      const tag=String(++id);const start=performance.now();ssh.stdin.write(`${tag} ${kind}\n`);
      const line=await next(6000);const elapsed=performance.now()-start;
      if(!line.startsWith(tag+' ') || line.length!==tag.length+1+(kind==='frame'?16384:1)) throw Error('unexpected response');
      groups[kind].push(elapsed);await delay(140);
    }
  }
} catch(e){console.error(`Incomplete: ${e.message}`);process.exitCode=1;}
finally {
  const done=ssh.exitCode==null && ssh.signalCode==null ? once(ssh,'close').catch(()=>{}) : Promise.resolve();
  ssh.stdin.end();lines.close();const reap=setTimeout(()=>ssh.kill(),900).unref();await done;clearTimeout(reap);
  console.log('Tiny request/reply:',summarize(groups.small));console.log('16 KiB downstream reply:',summarize(groups.frame));
}
