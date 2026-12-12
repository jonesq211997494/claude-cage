// Bounded local state. Partition on the saved connection, not UI defaults or preferences.
import fs from 'node:fs';
import path from 'node:path';
import {hash} from './build-info.mjs';
import {connectionKey,readSettings,parseConnection,atomicSettings} from './connection-policy.mjs';

export function partition(dir) {
  const file=path.join(dir,'app-config.json');
  const get=()=>hash(connectionKey(parseConnection(readSettings(file))));
  let id;
  try { id=get(); } catch { return null; }
  return {id,current(){try{return get()===id;}catch{return false;}}};
}
export function store(dir,kind,scope,initial,limit=1024*1024) {
  const file=path.join(dir,`${kind}-${scope?.id}.json`);
  function read(){
    if(!scope?.current()) throw Error('当前连接无法确认');
    const st=fs.lstatSync(file,{throwIfNoEntry:false});
    if(st && (!st.isFile() || st.size>limit || st.nlink!==1)) throw Error('存储异常');
    const raw=readSettings(file);
    const data=raw===null ? structuredClone(initial) : JSON.parse(raw);
    if(data?.schema!==1) throw Error('未知存储版本');
    return {raw,data};
  }
  // Only one process owns each file: the execution owner writes job events;
  // metadata, approvals and monitoring belong to the single UI server.
  function update(fn){
    const {raw,data}=read();
    const result=fn(data);
    if(!scope.current() || Buffer.byteLength(JSON.stringify(data,null,2))>=limit) throw Error('连接已变更或记录超限');
    atomicSettings(file,raw,data);
    return result;
  }
  return {get:()=>read().data,update};
}
