// The phone only signs short-lived challenges. There is deliberately no phone listener.
import {createPublicKey,randomBytes,verify} from 'node:crypto';
import path from 'node:path';
import {partition,store} from './state-store.mjs';
import {readSettings} from './connection-policy.mjs';
import {hash} from './build-info.mjs';

const nonce=()=>randomBytes(24).toString('base64url');
const fail=()=>{throw Error('设备、请求内容或有效期不匹配');};
const devices=(dir,scope)=>store(dir,'devices',scope,{schema:1,required:false,keys:[]});
function registry(db){
  const d=db.get();
  if(typeof d.required!=='boolean'||!Array.isArray(d.keys)||d.keys.length>8||(d.required&&!d.keys.length)||
     d.keys.some(k=>!keyOf(k.publicKey)||k.id!==hash(k.publicKey).slice(0,24))) fail();
  return d;
}
function keyOf(spki){
  if(typeof spki!=='string'||!/^[A-Za-z0-9+/]{122}==$/.test(spki)) fail();
  const key=createPublicKey({key:Buffer.from(spki,'base64'),format:'der',type:'spki'});
  if(key.asymmetricKeyDetails?.namedCurve!=='prime256v1'||key.export({format:'der',type:'spki'}).toString('base64')!==spki) fail();
  return key;
}
export function createDevices(dir,scope,clock=Date.now){
  const db=devices(dir,scope),pending=new Map();
  function issue(type,description,binding){
    const at=clock();
    for(const [id,r] of pending) if(r.end<=at||at<r.at) pending.delete(id);
    if(pending.size>=16) fail();
    const id=nonce(),end=at+120000;
    const challenge=JSON.stringify(['CAGE-1',type,scope.id.slice(0,12),description,id,end]);
    pending.set(id,{at,end,type,challenge,binding});
    return {challenge,id,end};
  }
  function redeem(type,binding,proof){
    const r=pending.get(proof?.id);
    if(!r) fail();
    pending.delete(proof.id);
    if(r.type!==type||r.binding!==binding||clock()<r.at||clock()>=r.end||!scope.current()) fail();
    const key=keyOf(proof.publicKey);
    if(typeof proof.signature!=='string'||proof.signature.length!==88||!verify('sha256',Buffer.from(r.challenge),{key,dsaEncoding:'ieee-p1363'},Buffer.from(proof.signature,'base64'))) fail();
    return hash(proof.publicKey).slice(0,24);
  }
  function manage(action,body){
    const d=registry(db);
    if((action==='pair'||action==='register') && d.required) fail();
    if(action==='pair') return issue('pair','配对此手机，不授予执行权','pair');
    if(action==='register') {
      const id=redeem('pair','pair',body.proof);
      if(body.confirmed!==true||body.fingerprint!==id||d.keys.length>=8||d.keys.some(k=>k.id===id)) fail();
      db.update(x=>x.keys.push({id,publicKey:body.proof.publicKey}));
    } else if(action==='revoke'&&body.confirmed===true){
      db.update(x=>{
        if(!x.keys.some(k=>k.id===body.id)||(x.required&&x.keys.length<=1)) fail();
        x.keys=x.keys.filter(k=>k.id!==body.id);
      });
    } else if(action==='require'&&body.confirmed===true&&typeof body.required==='boolean') {
      if(body.required&&!d.keys.length) fail();
      if(d.required&&!body.required){
        if(!body.proof) return issue('disable','关闭本机算力二次审批','disable');
        const id=redeem('disable','disable',body.proof);
        if(!d.keys.some(k=>k.id===id)) fail();
      }
      db.update(x=>{x.required=body.required;});
    } else if(action!=='list') fail();
    if(action!=='list') pending.clear();
    const updated=registry(db);
    return {required:updated.required,devices:updated.keys.map(k=>k.id)};
  }
  function authorize(project,expected,body){
    const d=registry(db);
    if(!d.required) return {};
    const binding=hash(JSON.stringify([scope.id,project,expected,body.mode,body.localExec,body.autoMount===true,
      readSettings(path.join(dir,'live-mounts.json')),readSettings(path.join(dir,'local-exec-denied.json')),d]));
    if(!body.proof) return {request:issue('compute',`RW + 本机算力 · 项目 ${hash(project).slice(0,16)} · ${body.autoMount===true?'含挂载':'不自动挂载'}`,binding)};
    const device=redeem('compute',binding,body.proof);
    if(body.confirmed!==true||!d.keys.some(k=>k.id===device)) fail();
    const issued=clock(),expiry=issued+30000;
    return {approved:target=>target===project && clock()>=issued && clock()<expiry && scope.current() && registry(db).keys.some(k=>k.id===device)};
  }
  return {manage,authorize};
}
// The operator CLI has no phone proof channel. Never gate a denial or a revoke.
export function checkApproval(dir,project,approved){
  const scope=partition(dir);
  if(!scope||registry(devices(dir,scope)).required && approved?.(project)!==true) throw Error('本次算力授权需要在 Cage 窗口完成手机二次确认');
}
