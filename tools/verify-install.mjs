// Exercise the four Windows entry points on a locally built and trusted ZIP only.
// No system Node on the child PATH, no browser opening, no saved connection or license.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import net from 'node:net';
import {once} from 'node:events';
import {execFileSync,spawnSync} from 'node:child_process';
import {setTimeout as wait} from 'node:timers/promises';
import assert from 'node:assert/strict';
import {verifyTree,lifecycle} from './installer.mjs';
import {hash,fingerprint} from '../build-info.mjs';

assert.equal(process.platform,'win32');
const zip=path.resolve(process.argv[2]),here=path.dirname(import.meta.dirname);
const read=p=>fs.readFileSync(p), json=p=>JSON.parse(read(p));
const expected=hash(read(path.join(here,'release-manifest.json')));
assert.equal(hash(read(zip)),read(zip+'.sha256').toString().split(' ')[0]);
const temp=fs.mkdtempSync(path.join(os.tmpdir(),'Cage 安装回归 '));
const at=n=>path.join(temp,n),root=at('受管 程序'),data=at('独立 数据'),unpacked=at('解压 目录');
const win=process.env.SystemRoot,cmd=path.join(win,'System32/cmd.exe');
const env={SystemRoot:win,windir:win,ComSpec:cmd,PATH:temp,LOCALAPPDATA:temp,APPDATA:temp,HOME:temp,USERPROFILE:temp,TEMP:temp,TMP:temp,
  CAGE_INSTALL_ROOT:root,CAGE_APP_DATA_DIR:data,CAGE_NO_BROWSER:'1',CAGE_UI_PORT:'0',CAGE_EXEC_DISABLE_TUNNEL:'1'};
const stateFile=path.join(root,'install-state.json'),state=()=>json(stateFile),tree=id=>path.join(root,'versions',id);
const sentinel=path.join(data,'unrelated.bin');
const alive=pid=>{try{process.kill(pid,0);return true;}catch(e){if(e.code!=='ESRCH')throw e;return false;}};
let live,success=false;
try {
  fs.mkdirSync(data);fs.writeFileSync(sentinel,Buffer.from([0,1,2,255]));fs.mkdirSync(unpacked);
  execFileSync(path.join(win,'System32/tar.exe'),['-xf',zip],{cwd:unpacked,windowsHide:true});
  const names=fs.readdirSync(unpacked);assert.equal(names.length,1);
  const bundle=path.join(unpacked,names[0]);const pkg=verifyTree(bundle,expected);
  assert.equal(pkg.id,expected);assert.equal(hash(read(path.join(bundle,'runtime/node.exe'))),hash(read(process.execPath)));
  console.log('ZIP and full extracted tree OK:',pkg.files.size,'files');
  function run(action,{fail=false,port=0}={}){
    // Only a fixed batch name goes to cmd. Use its cwd for the Unicode path.
    assert.ok(['Install','Start','Recover','Rollback'].includes(action));
    const r=spawnSync(cmd,['/d','/c',action+'.cmd'],{cwd:path.join(bundle,'tools'),windowsHide:true,timeout:50000,encoding:'utf8',env:{...env,CAGE_UI_PORT:String(port)},input:'\r\n'});
    if(r.error)throw r.error;
    assert.equal(r.status,fail?1:0,action+': '+r.stdout+' '+r.stderr);
    if(!fail)assert.ok(r.stdout.includes(state().current));
    assert.deepEqual(read(sentinel),Buffer.from([0,1,2,255]));
    return r.stdout;
  }
  async function boot(checkBusy=false){
    const text=run('Start'),marker=json(path.join(data,'managed-process.json'));
    assert.equal(json(path.join(root,'launch-pid.json')).pid,marker.pid);
    assert.match(String(marker.port),/^\d+$/);assert.ok(marker.port>0&&marker.port<=65535);
    const origin=`http://127.0.0.1:${marker.port}`;assert.ok(text.includes(origin+'/'));
    live=marker.pid;assert.ok(alive(live));assert.equal(state().pending,false);
    try {
      const acp=json(path.join(data,'acp-endpoint.json'));
      assert.equal(path.relative(tree(state().current),acp.command),path.join('runtime','node.exe'));
      assert.deepEqual(acp.args,[path.join(tree(state().current),'collab','cage-acp.mjs')]);
      const response=await fetch(origin+'/',{redirect:'error',signal:AbortSignal.timeout(5000)});
      assert.equal(response.status,200);
      assert.equal(hash(Buffer.from(await response.arrayBuffer())),pkg.files.get('public/index.html'));
      if(checkBusy)for(const a of ['Install','Start','Recover','Rollback'])run(a,{fail:true});
    } finally {
      const ack=await fetch(origin+'/api/app/window-closed',{method:'POST',redirect:'error',headers:{origin,connection:'close'},signal:AbortSignal.timeout(5000)});
      assert.equal(ack.status,200);assert.equal((await ack.json()).ok,true);
      const end=Date.now()+15000;
      while(alive(live)&&Date.now()<end)await wait(125);
      assert.equal(alive(live),false,'setup service did not release its PID');live=null;
    }
  }
  // Create a synthetic predecessor from identical, verified binaries, not an old installation.
  const old=at('合成 旧版');fs.cpSync(bundle,old,{recursive:true});
  const oldManifest=path.join(old,'release-manifest.json'),m=json(oldManifest);m.version='1.2.99';
  for(const n of ['package.json','package-lock.json']){
    const p=path.join(old,n),obj=json(p);obj.version=m.version;if(obj.packages)obj.packages[''].version=m.version;
    fs.writeFileSync(p,JSON.stringify(obj));m.files[n]=hash(read(p));
  }
  m.fingerprint=fingerprint(m.files);fs.writeFileSync(oldManifest,JSON.stringify(m));
  const prior=verifyTree(old).id;
  // Clean install and idempotent install use the actual locally built release bytes.
  run('Install');assert.equal(state().current,expected);assert.equal(state().pending,true);
  const initial=read(stateFile);run('Install');assert.deepEqual(read(stateFile),initial);
  fs.unlinkSync(stateFile);run('Recover');assert.deepEqual(read(stateFile),initial);
  await boot(true);verifyTree(tree(expected),expected);
  fs.appendFileSync(path.join(tree(expected),'public/phone.html'),'broken');
  run('Start',{fail:true});run('Recover',{fail:true});run('Install');
  assert.equal(state().pending,true);assert.equal(state().previous,null);
  assert.ok(fs.readdirSync(path.join(root,'versions')).some(n=>n.startsWith('.damaged-')));
  await boot();verifyTree(tree(expected),expected);
  console.log('Clean/repeat install, missing pointer, IPC, UI, busy refusal, exit and exact bundle repair OK');
  // Use a fresh root but keep the same isolated data sentinel for the upgrade matrix.
  const upgrade=at('升级 程序');fs.renameSync(root,upgrade);
  await lifecycle('install',{root,data,bundle:old});await boot();assert.equal(state().current,prior);
  await assert.rejects(lifecycle('install',{root,data,bundle,checkpoint:stage=>{if(stage==='before-switch')throw Error('injected interruption');}}),/injected interruption/);
  assert.equal(state().current,prior);verifyTree(tree(prior),prior);
  run('Install');assert.equal(state().previous,prior);assert.equal(state().pending,true);
  run('Recover');assert.equal(state().current,prior);
  run('Install');const occupied=net.createServer(s=>s.destroy()).listen(0,'127.0.0.1');await once(occupied,'listening');
  try {run('Start',{fail:true,port:occupied.address().port});assert.equal(state().current,prior);}
  finally{occupied.close();}
  console.log('Interrupted upgrade, pending recovery and real port conflict fallback OK');
  run('Install');await boot();assert.equal(state().current,expected);verifyTree(tree(expected),expected);
  fs.writeFileSync(stateFile,'{');run('Recover');assert.equal(state().current,expected);assert.equal(state().pending,false);
  run('Rollback');assert.equal(state().current,prior);await boot();verifyTree(tree(prior),prior);
  run('Install');await boot();assert.equal(state().current,expected);
  fs.appendFileSync(path.join(tree(expected),'public/phone.html'),'corrupt');
  run('Start',{fail:true});run('Recover');assert.equal(state().current,prior);
  run('Install');verifyTree(tree(expected),expected);await boot();
  assert.deepEqual(read(sentinel),Buffer.from([0,1,2,255]));assert.ok(!fs.existsSync(path.join(data,'app-config.json')));
  assert.equal(fs.existsSync(path.join(root,'.install.lock')),false);
  console.log('Upgrade, damaged pointer, rollback + restart, damaged tree, repair + restart and unchanged sentinel OK');
  success=true;
}finally{
  if(success&&!live)fs.rmSync(temp,{recursive:true,force:true,maxRetries:3});
  else console.error('Isolated evidence retained:',temp,'test PID:',live??'not confirmed');
}
