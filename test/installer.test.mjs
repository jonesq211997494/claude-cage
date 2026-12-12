import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {hash,fingerprint} from '../build-info.mjs';
import {lifecycle,verifyTree} from '../tools/installer.mjs';
import {fixture} from './synthetic.mjs';
function setup(t){
  const {file}=fixture(t),root=file('受管 程序'),data=file('独立 数据');
  fs.mkdirSync(data);fs.writeFileSync(path.join(data,'synthetic'),'unchanged');
  const at=n=>path.join(root,n);
  function build(version,suffix=''){
    const dir=file('bundle '+version+suffix);
    const m={version,platform:process.platform,arch:process.arch,node:process.versions.node,files:{},runtime:{},dependencies:{}};
    for(const p of ['package.json','server.mjs','tools/installer.mjs','license.mjs','node_modules/ws/package.json','runtime/node.exe','runtime/LICENSE']){
      const text=p==='package.json'?JSON.stringify({version}):p+suffix;
      const dest=path.join(dir,p);fs.mkdirSync(path.dirname(dest),{recursive:true});fs.writeFileSync(dest,text);
      m[p.startsWith('runtime/')?'runtime':p.startsWith('node_modules/')?'dependencies':'files'][p]=hash(text);
    }
    m.fingerprint=fingerprint(m.files);fs.writeFileSync(path.join(dir,'release-manifest.json'),JSON.stringify(m));return dir;
  }
  const a=build('1.2.0'),b=build('1.3.0');
  const run=(action,opts={})=>lifecycle(action,{root,data,bundle:a,start:async()=>'http://127.0.0.1:39997/',...opts});
  const init=async()=>{await run('install');return run('start');};
  return {a,b,data,root,at,build,run,init};
}
test('install, verify, upgrade, recover pending, rollback and keep data in a separate Unicode path',async t=>{
  const {run,init,b,data,build}=setup(t);const old=await init();
  assert.equal((await run('install')).current,old.current);
  await assert.rejects(run('install',{bundle:build('1.2.0','conflict')}));
  const update=await run('install',{bundle:b});assert.equal(update.previous,old.current);assert.equal(update.pending,true);
  assert.equal((await run('recover')).current,old.current);
  await run('install',{bundle:b});assert.equal((await run('start')).pending,false);
  await assert.rejects(run('install'),/降级/);assert.equal((await run('rollback')).current,old.current);
  assert.equal(fs.readFileSync(path.join(data,'synthetic'),'utf8'),'unchanged');
});
for(const stage of ['staged','before-switch','corrupt-stage'])test('operation interrupted at '+stage+' keeps previous tree usable',async t=>{
  const {run,init,b}=setup(t);const old=await init();
  await assert.rejects(run('install',{bundle:b,checkpoint:(name,p)=>{
    if(stage===name)throw Error('interrupt');if(stage==='corrupt-stage'&&name==='staged')fs.appendFileSync(path.join(p,'server.mjs'),'changed');
  }}));assert.equal((await run('status')).current,old.current);assert.equal((await run('install',{bundle:b})).pending,true);
});
for(const live of [false,true])test('failed startup restores only if no uncertain live child, live='+live,async t=>{
  const {run,init,b}=setup(t);const old=await init(),next=await run('install',{bundle:b});
  await assert.rejects(run('start',{start:async (dir,data,pid)=>{if(live)pid(process.pid);throw Error('no receipt');}}));
  assert.equal((await run('status')).current,live?next.current:old.current);if(live)await assert.rejects(run('recover'));
});
for(const problem of ['missing','invalid'])test('recover from a '+problem+' state using only verified backups',async t=>{
  const {run,init,at}=setup(t);const old=await init();const file=at('install-state.json');
  if(problem==='missing')fs.unlinkSync(file);else fs.writeFileSync(file,'{');
  await assert.rejects(run('install'));assert.equal((await run('recover')).current,old.current);
});
for(const problem of ['runtime','extra','missing','hardlink','link','traversal','platform'])test('tree rejects '+problem, t=>{
  const {a,data}=setup(t),p=n=>path.join(a,n);
  if(problem==='runtime')fs.appendFileSync(p('runtime/node.exe'),'!');
  if(problem==='extra')fs.writeFileSync(p('extra'),'x');
  if(problem==='missing')fs.unlinkSync(p('server.mjs'));
  if(problem==='hardlink')fs.linkSync(p('server.mjs'),path.join(data,'alias'));
  if(problem==='link')fs.symlinkSync(data,p('alias'),'junction');
  if(['traversal','platform'].includes(problem)){
    const f=p('release-manifest.json'),m=JSON.parse(fs.readFileSync(f));
    if(problem==='traversal')m.dependencies['node_modules/../x']=hash('x');else m.platform='unsupported';fs.writeFileSync(f,JSON.stringify(m));
  }
  assert.throws(()=>verifyTree(a));
});
test('never overwrite legacy folders, overlap data or switch a live or unknown installation',async t=>{
  const {run,data,root,at,b,init}=setup(t);
  await assert.rejects(run('install',{data:at('nested')}));await assert.rejects(run('install',{root:data,data:root}));
  const old=await init();const marker=path.join(data,'managed-process.json');
  for(const pid of [process.pid,0]){fs.writeFileSync(marker,JSON.stringify({pid}));await assert.rejects(run('install',{bundle:b}));}
  fs.unlinkSync(marker);await run('install',{bundle:b});fs.appendFileSync(at('versions/'+old.current+'/server.mjs'),'!');await assert.rejects(run('rollback'));
});
test('a second failed recovery claim is resumable only after its owner exits',async t=>{
  const {run,init,at}=setup(t);await init();
  const old=JSON.stringify({pid:2147483646,nonce:'lost'}),name=at('.interrupted-'+hash(old));
  fs.writeFileSync(at('.install.lock'),old);
  fs.writeFileSync(name,JSON.stringify({pid:process.pid,interrupted:hash(old)}));
  await assert.rejects(run('recover'));assert.equal(fs.readFileSync(at('.install.lock'),'utf8'),old);
  fs.writeFileSync(name,JSON.stringify({pid:2147483646,interrupted:hash(old)}));
  assert.equal((await run('recover')).pending,false);
});
test('restore the very first pending pointer, and repair from an exact package without deleting evidence',async t=>{
  const {run,at}=setup(t);const first=await run('install');
  fs.writeFileSync(at('install-state.json'),'{');assert.deepEqual(await run('recover'),first);
  await run('start');fs.appendFileSync(at('versions/'+first.current+'/server.mjs'),'!');
  await assert.rejects(run('start'));await assert.rejects(run('recover'));
  assert.deepEqual(await run('install'),first);assert.equal((await run('start')).pending,false);
  assert.ok(fs.readdirSync(at('versions')).some(n=>n.startsWith('.damaged-')));
});
for(const stage of ['quarantined','published'])test('same-package repair interrupted at '+stage+' needs a fresh receipt and can resume',async t=>{
  const {run,at,init}=setup(t);const first=await init();
  fs.appendFileSync(at('versions/'+first.current+'/server.mjs'),'damaged');
  await assert.rejects(run('install',{checkpoint:name=>{if(name===stage)throw Error('interrupt');}}),/interrupt/);
  assert.equal(JSON.parse(fs.readFileSync(at('install-state.json'))).pending,true);
  if(stage==='quarantined')await assert.rejects(run('start'));
  assert.equal((await run('install')).pending,true);
  assert.deepEqual(await run('start'),first);
  assert.equal(fs.readdirSync(at('versions')).filter(n=>n.startsWith('.damaged-')).length,1);
});
test('a failed post-switch backup reports the committed pointer and preserves the old verified release',async t=>{
  const {run,at,init,b}=setup(t);const first=await init();
  await assert.rejects(run('install',{bundle:b,checkpoint:name=>{if(name==='before-switch')fs.renameSync(at('backups'),at('held'));}}),/程序指针已切换/);
  fs.renameSync(at('held'),at('backups'));
  assert.equal((await run('status')).pending,true);
  assert.equal((await run('recover')).current,first.current);
});
test('dead installer lock is quarantined, live lock is not stolen',async t=>{
  const {run,init,at}=setup(t);await init();const lock=at('.install.lock');
  fs.writeFileSync(lock,JSON.stringify({pid:process.pid}));await assert.rejects(run('recover'));
  fs.writeFileSync(lock,JSON.stringify({pid:2147483646,nonce:'interrupted'}));assert.equal((await run('recover')).pending,false);
});
