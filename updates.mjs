// Signed, read-only inventories. An HTTPS endpoint is a transport, not a trust anchor.
import {createPublicKey,verify} from 'node:crypto';
import {fingerprint,isSource} from './build-info.mjs';
const version=/^(?:0|[1-9]\d{0,5})\.(?:0|[1-9]\d{0,5})\.(?:0|[1-9]\d{0,5})$/;
const digest=/^[0-9a-f]{64}$/;
const fail=()=>{throw Error('更新信息缺失、过期、不可信或不兼容');};
export function checkInventory(current,packet,key,now=Date.now()){
  const pub=createPublicKey(key);
  if(pub.asymmetricKeyType!=='ed25519'||typeof packet?.payload!=='string'||packet.payload.length>524288||typeof packet.signature!=='string'||
    !verify(null,Buffer.from(packet.payload),pub,Buffer.from(packet.signature,'base64'))) fail();
  const {manifest:m,product,expires,archiveSha256}=JSON.parse(packet.payload);
  if(product!=='claude-cage-vm-ui'||!Number.isSafeInteger(expires)||expires<=now||!Number.isSafeInteger(m?.builtAt)||m.builtAt>now||m.builtAt<=0||
    !version.test(m.version)||!version.test(current.version)||!version.test(m.node)||!digest.test(archiveSha256)||m.fingerprint!==fingerprint(m.files)||
    !m.files['server.mjs']||!m.files['tools/installer.mjs']||!m.files['license.mjs']||!m.files['package-lock.json']||!m.runtime['runtime/node.exe']||!m.runtime['runtime/LICENSE']||!m.dependencies['node_modules/ws/package.json']) fail();
  const delta=m.version.split('.').map((n,i)=>Number(n)-Number(current.version.split('.')[i])).find(n=>n!==0)??0;
  const changed={};
  for(const kind of ['files','dependencies','runtime']){
    const validName=n=>kind==='files'?isSource(n):kind==='runtime'?['runtime/node.exe','runtime/LICENSE'].includes(n):/^node_modules\/[\w@./-]+$/.test(n)&&!n.includes('..');
    const names=new Set([...Object.keys(m[kind]),...Object.keys(current[kind])]);
    if([...names].some(n=>!validName(n)||(Object.hasOwn(m[kind],n)&&!digest.test(m[kind][n])))) fail();
    changed[kind]=[...names].filter(n=>m[kind][n]!==current[kind][n]);
  }
  const compatible=m.arch===current.arch && m.platform===current.platform && m.version.split('.')[0]===current.version.split('.')[0] && Number(m.node.split('.')[0])>=24;
  return {version:m.version,compatible,state:!compatible?'incompatible':delta>0?'available':delta<0?'older':Object.values(changed).some(x=>x.length)?'conflict':'current',changed,archiveSha256};
}
export async function discover(current,{url,key,packet,request=fetch}){
  if(!key) fail();
  if(packet===undefined){
    const endpoint=new URL(url);
    if(endpoint.protocol!=='https:'||endpoint.username||endpoint.password||endpoint.hash||endpoint.search) fail();
    const res=await request(endpoint,{redirect:'error',cache:'no-store',credentials:'omit',signal:AbortSignal.timeout(8000)});
    if(!res.ok) fail();
    const buffers=[];let size=0;
    for await(const b of res.body){if((size+=b.length)>786432)fail();buffers.push(b);}
    packet=JSON.parse(Buffer.concat(buffers));
  }
  return checkInventory(current,packet,key);
}
