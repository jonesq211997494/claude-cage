import {randomUUID} from 'node:crypto';
import {hash} from './build-info.mjs';
import {partition,store} from './state-store.mjs';

const finalStates=['completed','failed','killed','timeout'];
const validTime=(t,now)=>Number.isSafeInteger(t) && t>0 && t<=now;
const idOK=id=>typeof id==='string' && /^job_[a-z0-9]+_[a-f0-9]{6}$/.test(id);
const label=(v,max=48)=>{
  if(typeof v!=='string' || v.length>max || /[\p{Cc}\p{Cf}\\/:@]|(?:token|passwd|password|secret|api.key|bearer|sk-)/iu.test(v)) throw Error('仅限非敏感标签');
  return v.trim();
};
function numericMap(input){
  const entries=Object.entries(input??{});
  if(entries.length>12 || entries.some(([k,v])=>!/^[\p{L}][\p{L}\d_.-]{0,23}$/u.test(k)||!Number.isFinite(v))) throw Error('只支持数字参数和指标');
  return Object.fromEntries(entries);
}
function metadata(body){
  return {name:label(body.name),group:label(body.group??''),note:label(body.note??'',120),
    params:numericMap(body.params),metrics:numericMap(body.metrics),archived:body.archived===true};
}
const eventStore=(dir,scope)=>store(dir,'experiments-events',scope,{schema:1,rows:[]});
// Record only observations delivered by the actual executor. Nothing here launches work.
export function jobRecorder(dir,clock=Date.now){
  const scope=dir && partition(dir);
  if(!scope) return ()=>{};
  const events=eventStore(dir,scope);
  return (type,j,env)=>{
    const now=clock();
    const ended=type==='finish';
    if(!idOK(j.id)||!validTime(j.startedAt,now)||!scope.current()) return;
    if(ended ? (!finalStates.includes(j.status)||!validTime(j.finishedAt,now)||j.finishedAt<j.startedAt||j.busy!==false||
        (['killed','timeout'].includes(j.status)?j.stopState!=='confirmed':j.stopState!==null)) :
        (type!=='start'||j.status!=='running'||j.busy!==true)) return;
    const mib=text=>/^\d+ MiB$/.test(text)?Number.parseInt(text,10):null;
    const gpus=Array.isArray(env?.gpus)?env.gpus.slice(0,8).map(g=>({totalMiB:mib(g.memoryTotal),freeMiB:mib(g.memoryFree)})):[];
    events.update(data=>{
      if(data.rows.some(r=>r.id===j.id && r.finishedAt)) return;
      // An old start record alone never proves that a job is still running after a restart.
      const row={id:j.id,project:hash(String(j.localCwd)).slice(0,12),startedAt:j.startedAt,
        finishedAt:ended?j.finishedAt:null,status:ended?j.status:'unconfirmed',gpus};
      data.rows=[row,...data.rows.filter(r=>r.id!==j.id)].slice(0,500);
    });
  };
}
export function createExperiments(dir,scope=partition(dir)){
  const events=eventStore(dir,scope);
  const user=store(dir,'experiments-metadata',scope,{schema:1,plans:[],info:{}},3*1024*1024);
  function list(){
    const {plans,info}=user.get();
    return [...plans,...events.get().rows.map(r=>({...r,...(info[r.id]?metadata(info[r.id]):{})}))];
  }
  function handle(action,body){
    if(action!=='list') user.update(data=>{
      const ids=new Set(events.get().rows.map(r=>r.id));
      for(const key of Object.keys(data.info)) if(!ids.has(key)) delete data.info[key];
      const i=data.plans.findIndex(p=>p.id===body.id);
      if(action==='plan' && data.plans.length<100 && body.name?.trim()) data.plans.push({id:randomUUID(),status:'planned',...metadata(body)});
      else if(action==='edit' && i>=0) Object.assign(data.plans[i],metadata(body));
      else if(action==='edit' && ids.has(body.id)) data.info[body.id]=metadata(body);
      else if(action==='remove' && i>=0 && body.confirmed===true) data.plans.splice(i,1);
      else if(action==='up' && i>0) data.plans.splice(i-1,0,...data.plans.splice(i,1));
      else throw Error('无效的实验操作');
    });
    return {ok:true,rows:list()};
  }
  return {list,handle,terminal:()=>events.get().rows.filter(r=>idOK(r.id)&&finalStates.includes(r.status)&&validTime(r.finishedAt,Date.now()))};
}

// Claim durably before sending. A crash or timeout leaves an unknown receipt, never a retry.
export function completionQueue(dir,scope,notify,clock=Date.now){
  const db=store(dir,'operations-notifications',scope,{schema:1,since:null,receipts:[]});
  let sending=false;
  function configure(enabled){
    if(typeof enabled!=='boolean') throw Error('通知设置无效');
    db.update(d=>{d.since=enabled?(d.since??clock()):null;});
  }
  async function drain(load){
    if(sending||!db.get().since) return;
    sending=true;
    try {
      const rows=load();
      for(const r of rows){
        const d=db.get();
        if(!d.since) break;
        if(!idOK(r.id)||!finalStates.includes(r.status)||!validTime(r.finishedAt,clock())||r.finishedAt<=d.since||d.receipts.some(e=>e.id===r.id)) continue;
        db.update(data=>{
          const active=new Set(rows.map(row=>row.id));
          data.receipts=[{id:r.id,at:clock(),result:'unknown'},...data.receipts.filter((e,i)=>i<100||active.has(e.id))];
        });
        let result='unknown';
        try {const ack=await notify(`Cage 实验 ${hash(r.id).slice(0,8)} · ${r.status}`);if(ack?.ok===true) result='sent';else if(ack?.rejected===true) result='rejected';} catch {}
        db.update(data=>{data.receipts.find(e=>e.id===r.id).result=result;});
        break;
      }
    } finally { sending=false; }
  }
  return {configure,drain,status(){const d=db.get();return {enabled:!!d.since,last:d.receipts[0]?.result??null};}};
}
