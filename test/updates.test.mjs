import test from 'node:test';
import assert from 'node:assert/strict';
import {generateKeyPairSync,sign} from 'node:crypto';
import {fingerprint,hash} from '../build-info.mjs';
import {checkInventory,discover} from '../updates.mjs';
const {privateKey,publicKey}=generateKeyPairSync('ed25519');
const key=publicKey.export({format:'pem',type:'spki'});
const files=Object.fromEntries(['server.mjs','tools/installer.mjs','license.mjs','package-lock.json'].map(n=>[n,hash(n)]));
const current={files,fingerprint:fingerprint(files),runtime:{'runtime/node.exe':hash('exe'),'runtime/LICENSE':hash('license')},dependencies:{'node_modules/ws/package.json':hash('ws')},node:'26.0.0',arch:'x64',platform:'win32',version:'1.3.0',builtAt:100};
function packet(changes={},options={}){
  const manifest={...current,...changes};manifest.fingerprint=fingerprint(manifest.files);
  const payload=JSON.stringify({product:'claude-cage-vm-ui',manifest,archiveSha256:hash('archive'),expires:Date.now()+30000,...options});
  return {payload,signature:sign(null,Buffer.from(payload),privateKey).toString('base64')};
}
test('verified inventory classifies upgrades, conflicts, incompatible builds and downgrades',()=>{
  const check=m=>checkInventory(current,packet(m),key);
  assert.equal(check({}).state,'current');assert.equal(check({version:'1.2.9'}).state,'older');assert.equal(check({version:'1.4.0',arch:'arm64'}).state,'incompatible');
  const next={...files,'server.mjs':hash('changed')};assert.equal(check({files:next}).state,'conflict');const r=check({files:next,version:'1.10.0'});assert.equal(r.state,'available');assert.deepEqual(r.changed.files,['server.mjs']);
});
test('reject modified signature, expired data, wrong product, missing runtime or unsafe paths',()=>{
  const p=packet();for(const bad of [{...p,payload:p.payload+' '},packet({},{expires:1}),packet({},{product:'other'}),packet({runtime:{}}),packet({files:{...files,'../other':hash('x')}})])assert.throws(()=>checkInventory(current,bad,key));
});
test('manual inventory fetch is bounded and HTTPS only; offline verification makes no request',async()=>{
  let hits=0;const request=async(u,opts)=>{hits++;assert.equal(opts.redirect,'error');return new Response(JSON.stringify(packet()));};
  const url='https://example.invalid/inventory';await discover(current,{url,key,request});await discover(current,{key,packet:packet(),request});
  for(const packet of [null,false,'',0]) await assert.rejects(discover(current,{url,key,packet,request}));
  await assert.rejects(discover(current,{key,request,url:'http://example.invalid'}));assert.equal(hits,1);
  await assert.rejects(discover(current,{key,url,request:async()=>new Response(' '.repeat(800000))}));
});
