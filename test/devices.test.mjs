import test from 'node:test';
import assert from 'node:assert/strict';
import {webcrypto} from 'node:crypto';
import {fixture} from './synthetic.mjs';
import {hash} from '../build-info.mjs';
import {createDevices,checkApproval} from '../devices.mjs';
import {commitProjects,withProjectUpdate} from '../collab/project-policy.mjs';
const body={mode:'rw',localExec:true};
async function setup(t){
  const f=fixture(t),time={now:Date.now()};
  const {manage,authorize}=createDevices(f.dir,f.scope,()=>time.now);
  const c=webcrypto.subtle,key=await c.generateKey({name:'ECDSA',namedCurve:'P-256'},false,['sign','verify']);
  const publicKey=Buffer.from(await c.exportKey('spki',key.publicKey)).toString('base64');
  const sign=async ({id,challenge})=>({id,publicKey,signature:Buffer.from(await c.sign({name:'ECDSA',hash:'SHA-256'},key.privateKey,Buffer.from(challenge))).toString('base64')});
  const fingerprint=hash(publicKey).slice(0,24);
  assert.deepEqual(authorize(f.dir,null,body),{});
  const proof=await sign(manage('pair'));
  manage('register',{proof,fingerprint,confirmed:true});
  assert.throws(()=>manage('register',{proof,fingerprint,confirmed:true}));
  manage('require',{confirmed:true,required:true});
  return {...f,sign,manage,authorize,fingerprint,time,proof:async()=>({...body,confirmed:true,proof:await sign(authorize(f.dir,null,body).request)})};
}
test('paired Web Crypto keys: last device retained; disabling requires signed consent',async t=>{
  const f=await setup(t);
  assert.throws(()=>f.manage('pair'));
  assert.throws(()=>f.manage('revoke',{id:f.fingerprint,confirmed:true}));
  assert.equal(f.manage('list').devices.length,1);
  const req={confirmed:true,required:false};
  f.manage('require',{...req,proof:await f.sign(f.manage('require',req))});
  f.manage('revoke',{id:f.fingerprint,confirmed:true});
  assert.equal(f.manage('list').devices.length,0);
});
for(const mutation of ['project','expected','denied','mount','expired','clock','connection','action','signature','confirm'])test('approval rejected and consumed: '+mutation,async t=>{
  const f=await setup(t),proposal=await f.proof();
  if(mutation==='denied')f.put('local-exec-denied.json',[f.dir]);
  if(mutation==='mount')f.put('live-mounts.json',[]);
  if(mutation==='expired')f.time.now+=120000;
  if(mutation==='clock')f.time.now--;
  if(mutation==='connection')f.put('app-config.json',{});
  if(mutation==='action')proposal.autoMount=true;
  if(mutation==='signature')proposal.proof.signature='A'.repeat(88);
  if(mutation==='confirm')proposal.confirmed=false;
  assert.throws(()=>f.authorize(mutation==='project'?f.file('other'):f.dir,mutation==='expected'?'[]':null,proposal));
  assert.throws(()=>f.authorize(f.dir,null,proposal));
});
test('common project writer rejects CLI bypass and rechecks before publishing; denial needs no approval',async t=>{
  const f=await setup(t);let calls=0;
  const run=(grant,approved)=>withProjectUpdate(f.dir,f.scope.current,(_,expected)=>commitProjects({base:f.dir,current:f.scope.current,expected,project:f.dir,grant,approved,
    list:[{path:f.dir,mode:'rw',localExec:grant}],readDaemon:async()=>({ok:true,running:true,execPolicy:1,connectionMatches:true,instanceId:'one',expiresAt:Date.now()+5000,busy:false}),syncRemote:async()=>{calls++;}}));
  await assert.rejects(run(true),/手机/);assert.equal(calls,0);
  const b=await f.proof(),{approved}=f.authorize(f.dir,null,b);
  assert.throws(()=>f.authorize(f.dir,null,b));
  assert.throws(()=>checkApproval(f.dir,f.file('other'),approved));
  f.time.now--;assert.throws(()=>checkApproval(f.dir,f.dir,approved));
  f.time.now++;await run(true,approved);assert.equal(calls,1);
  f.time.now+=31000;assert.throws(()=>checkApproval(f.dir,f.dir,approved));
  await run(false);assert.equal(calls,2);
});
