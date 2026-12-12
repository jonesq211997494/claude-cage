import test from 'node:test';
import assert from 'node:assert/strict';
import {Readable} from 'node:stream';
import fs from 'node:fs';
import vm from 'node:vm';
import path from 'node:path';
import {generateKeyPairSync,sign} from 'node:crypto';
import {fixture} from './synthetic.mjs';
import {hash} from '../build-info.mjs';
import {createOperations,jsonRequest,localRequest,takeOptions} from '../operations.mjs';
import {getProjectExecPolicy,planProjectExec} from '../local-exec-bridge.mjs';
import {withProjectUpdate} from '../collab/project-policy.mjs';

function body(input,content='application/json; charset=utf-8') {
  return Object.assign(Readable.from([Buffer.from(input)]),{method:'POST',headers:{'content-type':content}});
}
function setup(t,options={}) {
  const f=fixture(t), state={active:true,reads:0};
  const ops=createOperations({...f,options:takeOptions({}),events:()=>[],enabled:()=>state.active,
    status:async()=>{state.reads++;return {};},sshRun:async()=>{state.reads++;throw Error('unexpected transport');},...options});
  t.after(ops.stop);return {...f,ops,state};
}
test('local reads allow loopback only; writes require exact origin, host and port',()=>{
  for(const host of ['localhost:9999','127.0.0.1:9999']){
    const valid={host,origin:'http://'+host,'sec-fetch-site':'same-origin'};
    assert.ok(localRequest({headers:{host}},9999));assert.ok(localRequest({headers:valid},9999,true));
    for(const patch of [{origin:undefined},{origin:'null'},{origin:'http://other.invalid'},{host:'127.0.0.1:9998'},{'sec-fetch-site':'cross-site'}])assert.equal(localRequest({headers:{...valid,...patch}},9999,true),false);
  }
  assert.equal(localRequest({headers:{host:'other.invalid:9999'}},9999),false);
});
test('strict request JSON rejects malformed Unicode, wrong type, arrays and overflow',async()=>{
  for(const invalid of ['','null','1','[]','"hello"','{}{}',Buffer.from([123,34,255,34,58,49,125])])await assert.rejects(jsonRequest(body(invalid)));
  await assert.rejects(jsonRequest(body('{}','text/plain')));
  for(const n of [32768,786432]){
    assert.deepEqual(await jsonRequest(body('{}'.padEnd(n)),n),{});
    await assert.rejects(jsonRequest(body('{}'.padEnd(n+1)),n));
  }
});
test('opt-in secrets are removed from child environment; passive controls do not call transport',async t=>{
  const env={CAGE_WECOM_TOKEN:'fixture',CAGE_WECOM_AES:'example',CAGE_UPDATE_URL:'https://example.invalid/',OTHER:'keep'};
  assert.equal(takeOptions(env).config.token,'fixture');assert.deepEqual(env,{OTHER:'keep'});
  const {ops,state,put}=setup(t);ops.start();ops.start();
  const r=await ops.handle('monitor','report',{});assert.equal(r.wecom.callback,false);assert.equal(r.wecom.notifications,false);assert.equal(r.notifications.enabled,false);assert.equal(r.minutes,0);
  await assert.rejects(ops.handle('monitor','notify',{enabled:true,confirmed:true}));
  await assert.rejects(ops.handle('updates','check',{url:'https://example.invalid/'}));
  await assert.rejects(ops.handle('experiments','run',{}));await assert.rejects(ops.handle('devices','execute',{}));
  assert.equal((await ops.handle('experiments','plan',{name:'样例'})).rows.length,1);
  state.active=false;await assert.rejects(ops.handle('devices','pair',{}));state.active=true;
  put('app-config.json',{});await assert.rejects(ops.handle('experiments','list',{}));assert.equal(state.reads,0);
});
test('account transition and approval locks are exclusive and retain another owner',async t=>{
  const {ops,state,put,file}=setup(t);
  for(const [area,name] of [['history-share','account-changes.lock'],['devices','collab-projects.lock']]){
    put(name,'owner');await assert.rejects(ops.handle(area,'list',{}));assert.equal(JSON.parse(fs.readFileSync(file(name))),'owner');
  }
  assert.equal(ops.historyBusy(),true);assert.equal(state.reads,0);
});
const src=fs.readFileSync(new URL('../server.mjs',import.meta.url),'utf8');
function handler(start,end,ctx){
  const a=src.indexOf(start),b=src.indexOf(end,a+1);assert.ok(a>=0&&b>a);
  return vm.runInNewContext(`(async (pathname,req,res)=>{${src.slice(a,b)}})`,{
    ...ctx,jsonRequest,sendJson:(_,data,status=200)=>({data,status})});
}
test('protected operations discard a late response after license or connection changes',async()=>{
  for(const lost of ['license','connection','shutdown']){
    const ctx={CONN_MODE:'vps',shuttingDown:lost==='shutdown',settingsCurrent:()=>lost!=='connection',getLicenseStatus:()=>({valid:lost!=='license'}),
      accountChanges:{busy:()=>false},accountManager:{isBusy:()=>false},operations:{handle:async()=>({text:'never-return-this'})}};
    const route=handler("if (pathname.startsWith('/api/operations/'))",'// Diagnostic export',ctx);
    const r=await route('/api/operations/history-share/view',body('{}'));assert.equal(r.status,409);assert.doesNotMatch(JSON.stringify(r),/never-return-this/);
  }
});
test('actual allow handler returns a challenge before denial, mount or sync; only a fresh confirmed receipt proceeds once',async t=>{
  const f=setup(t),{ops,dir}=f,seen=[];
  const keys=generateKeyPairSync('ec',{namedCurve:'prime256v1'}),publicKey=keys.publicKey.export({type:'spki',format:'der'}).toString('base64');
  const proof=r=>({id:r.id,publicKey,signature:sign('sha256',Buffer.from(r.challenge),{key:keys.privateKey,dsaEncoding:'ieee-p1363'}).toString('base64')});
  const devices=(action,b={})=>ops.handle('devices',action,b);
  await devices('register',{proof:proof(await devices('pair')),fingerprint:hash(publicKey).slice(0,24),confirmed:true});
  await devices('require',{required:true,confirmed:true});
  const allow=handler('if (pathname === "/api/collab/allow"','if (pathname === "/api/collab/revoke"',{
    fs,path,APP_DATA_DIR:dir,CONN_MODE:'vps',stripSurroundingQuotes:s=>s,operations:ops,getProjectExecPolicy,planProjectExec,
    queueProjectUpdate:fn=>withProjectUpdate(dir,f.scope.current,fn),setProjectExecDenied:()=>seen.push('deny'),
    loadLiveMounts:()=>[],findDeepestLiveMountForRealPath:()=>null,resolveAndEnsureLocalWorkspace:async()=>{seen.push('mount');return {ok:true};},
    updateProjectAccess:(_,project,grant,res,expected,approved)=>{assert.ok(grant&&approved(project));seen.push('sync');return true;}
  });
  const send=extra=>allow('/api/collab/allow',body(JSON.stringify({mode:'rw',localExec:true,localPath:dir,autoMount:true,...extra})));
  const r=await send({});assert.equal(r.status,409);assert.deepEqual(seen,[]);
  const receipt={confirmed:true,proof:proof(r.data.request)};assert.equal(await send(receipt),true);await assert.rejects(send(receipt));
  assert.deepEqual(seen,['deny','mount','sync']);
});
