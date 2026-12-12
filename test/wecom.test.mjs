import test from 'node:test';
import assert from 'node:assert/strict';
import {createCipheriv,createDecipheriv,createHash,randomBytes} from 'node:crypto';
import {createWecom} from '../wecom.mjs';
const key=randomBytes(32),now=1800000000000;
const config={corp:'fixture',agent:'42',users:'alice',token:'fixtureToken',aes:key.toString('base64').slice(0,-1),port:34992,bot:'fixture-0123456789'};
function packet({who='alice',agent='42',cmd='状态',corp='fixture',get=false,t=now/1000}={}){
  const text=get?'verify-me':`<xml>\n<ToUserName><![CDATA[fixture]]></ToUserName><FromUserName><![CDATA[${who}]]></FromUserName><AgentID>${agent}</AgentID><MsgType><![CDATA[text]]></MsgType><Content><![CDATA[${cmd}]]></Content></xml>`;
  const pre=randomBytes(20);pre.writeUInt32BE(Buffer.byteLength(text),16);
  const buf=Buffer.concat([pre,Buffer.from(text+corp)]),n=32-buf.length%32;
  const c=createCipheriv('aes-256-cbc',key,key.subarray(0,16)).setAutoPadding(false);
  const enc=Buffer.concat([c.update(buf),c.update(Buffer.alloc(n,n)),c.final()]).toString('base64');
  const sig=createHash('sha1').update([config.token,String(t),'salt',enc].sort().join('')).digest('hex');
  const u=`/wecom?timestamp=${t}&nonce=salt&msg_signature=${sig}`;
  return get?['GET',u+'&echostr='+encodeURIComponent(enc)]:['POST',u,`<xml><Encrypt><![CDATA[${enc}]]></Encrypt></xml>`];
}
function app(props={}){return createWecom({config,status:()=>({diagnosis:{root:'SSH_TIMEOUT'},groups:{account:'alice@example.invalid',compute:'busy'}}),enabled:()=>true,clock:()=>now,...props});}
test('WeCom encrypted echo and allowlisted status; response is encrypted and contains no identity',()=>{
  const w=app();assert.equal(w.receive(...packet({get:true})),'verify-me');
  const p=packet(),res=w.receive(...p);assert.throws(()=>w.receive(...p));
  assert.doesNotMatch(res,/SSH_TIMEOUT/);
  const enc=res.match(/<Encrypt><!\[CDATA\[(.*?)\]\]>/)[1];
  const c=createDecipheriv('aes-256-cbc',key,key.subarray(0,16)).setAutoPadding(false);
  const buf=Buffer.concat([c.update(Buffer.from(enc,'base64')),c.final()]);
  const reply=buf.subarray(20,20+buf.readUInt32BE(16)).toString();assert.match(reply,/SSH_TIMEOUT/);assert.match(reply,/算力 busy/);assert.doesNotMatch(reply,/example/);
});
test('WeCom rejects control verbs, stale, wrong application, unknown sender, malformed XML and wrong signature before status',()=>{
  let reads=0;const w=app({status:()=>{reads++;return {};}});
  for(const opts of [{cmd:'执行'},{who:'bob'},{agent:'43'},{corp:'other'},{t:now/1000-301}])assert.throws(()=>w.receive(...packet(opts)));
  const [method,url,xml]=packet();for(const bad of ['<!DOCTYPE xml>'+xml,xml+xml,'x'.repeat(33000)])assert.throws(()=>w.receive(method,url,bad));
  assert.throws(()=>w.receive(method,url.replace('salt','bad'),xml));assert.equal(reads,0);
  assert.throws(()=>app({enabled:()=>false}).receive(...packet()));assert.throws(()=>app({config:{}}).receive(...packet()));
});
test('WeCom bot allows only a fixed digest, never follows redirects or retries failures',async()=>{
  let calls=0;const text='Cage 实验 1234abcd · completed';
  const w=app({request:async (url,o)=>{calls++;assert.equal(new URL(url).hostname,'qyapi.weixin.qq.com');assert.equal(o.redirect,'error');assert.equal(JSON.parse(o.body).text.content,text);return new Response('{"errcode":0}');}});
  assert.deepEqual(await w.notify('other'),{rejected:true});assert.deepEqual(await w.notify(text),{ok:true});assert.equal(calls,1);
  const unavailable=app({request:async()=>{calls++;throw Error('no receipt');}});assert.deepEqual(await unavailable.notify(text),{});assert.equal(calls,2);
});
