import fs from 'node:fs';
import path from 'node:path';
import {store} from './state-store.mjs';
import {projectReadOnly} from './collab/read-only.mjs';
import {classifyProbe} from './health-timeline.mjs';

const advice={
  VM_OFF:'本地虚拟机未运行，先核对所选 VM 和电源状态。',
  SSH_HOST_KEY:'主机身份不匹配。暂停连接，通过可信渠道核对主机指纹，不要跳过验证。',
  SSH_AUTH:'SSH 身份验证失败。核对账号、所选密钥和服务端授权。',
  SSH_TIMEOUT:'连接超时。核对主机、端口和网络可达性，不能据此判断账号状态。',
  SSH_UNAVAILABLE:'SSH 不可用。先复核主机地址、端口和服务状态。',
  PROBE_TIMEOUT:'SSH 可用，但环境检查超时，不能推断出口或账号异常。',
  PROBE_INCOMPLETE:'环境检查不完整，请核对检查组件版本。',
  EGRESS_UNVERIFIED:'未取得出口证明，不能判断环境是否符合要求。',
  ENV_REJECTED:'环境检查未通过，请核对策略报告，勿直接执行任务。',
  UNKNOWN:'缺少新鲜网络观测，可手动刷新状态。', OK:'最近网络和环境检查通过。'
};
const day=86400000;
const unknownCodes=['CHECK_ERROR','UNKNOWN','PROBE_INCOMPLETE','PROBE_TIMEOUT','EGRESS_UNVERIFIED'];
export function diagnose(code,groups,events=[]){
  const root=Object.hasOwn(advice,code)?code:'UNKNOWN';
  const details=[];
  const upstream=root==='VM_OFF'||root.startsWith('SSH_');
  if(groups.mount==='unmounted') details.push(upstream?'未挂载可能与上游故障相关，恢复后再核验。':'远端未挂载；若预期挂载，请手动核验隧道和远端挂载点。');
  if(groups.compute==='unavailable') details.push(upstream?'算力桥不可用，先复查 SSH。':'单独核对执行桥和工具版本；文件可用不代表算力可用。');
  if(groups.authorization==='mismatch') details.push('双端授权表不一致，请人工核对，勿重复提交。');
  if(groups.compute==='busy') details.push('执行任务忙碌不是网络故障。');
  const recent=events.slice(-8).map(e=>e.code);
  if(root==='OK'&&recent.slice(0,-1).some(c=>c!=='OK')) details.push('近期有异常，最近一次已通过。');
  if(root!=='UNKNOWN'&&root!=='OK'&&recent.slice(-3).filter(c=>c===root).length===3) details.push('连续三次同类异常，建议核对最近的配置变更。');
  return {root,advice:advice[root],details};
}
export function createMonitor({dir,scope,events,clock=Date.now,enabled}){
  const db=store(dir,'operations-health',scope,{schema:1,minutes:0,last:0,days:[],failedAt:null});
  let fault=false;
  function evidence(){
    const now=clock();
    let g;
    try {
      const file=path.join(dir,'collab-state.json');
      const st=fs.lstatSync(file);
      if(st.isFile()&&st.size<262144) g=projectReadOnly(JSON.parse(fs.readFileSync(file,'utf8')).readOnly,now);
    }catch{}
    const groups=Object.fromEntries(['account','seat','authorization','mount','compute'].map(k=>[k,g?.[k]?.state??'unknown']));
    const rows=events(), last=rows.at(-1);
    const code=last&&last.at<=now&&last.at>now-15000?last.code:'UNKNOWN';
    return {groups,diagnosis:diagnose(code,groups,rows)};
  }
  function record(code,scheduled){
    const now=clock(), dayId=Math.floor(now/day);
    const {groups,diagnosis}=evidence();
    db.update(data=>{
      if(data.last>now||data.days.at(-1)?.day>dayId) throw Error('时间异常');
      if(scheduled) data.last=now;
      data.days=data.days.filter(r=>r.day>dayId-365);
      if(data.days.at(-1)?.day!==dayId) data.days.push({day:dayId,incidents:0,recoveries:0,recoveryMs:0});
      const d=data.days.at(-1);
      function count(key,value){
        const n=d[key]??={yes:0,no:0,unknown:0};
        n[value===true?'yes':value===false?'no':'unknown']++;
      }
      const c=code??diagnosis.root;
      const ok=unknownCodes.includes(c)?null:c==='OK';
      count('network',ok);
      count('mount',groups.mount==='unknown'?null:groups.mount==='mounted');
      count('compute',['ready','busy'].includes(groups.compute)?true:groups.compute==='unavailable'?false:null);
      if(ok===false && !data.failedAt){data.failedAt=now;d.incidents++;}
      if(ok && data.failedAt && now>=data.failedAt){d.recoveries++;d.recoveryMs+=now-data.failedAt;data.failedAt=null;}
    });
    fault=false;
  }
  function tick(){
    try {
      const {minutes,last}=db.get();
      if([1,5,15,30,60].includes(minutes)&&clock()-last>=minutes*60000&&enabled()) record(null,true);
    }catch{fault=true;}
  }
  function report(days=30){
    const d=db.get(), today=Math.floor(clock()/day);
    if(![7,30,90,365].includes(days)) throw Error('统计区间无效');
    return {...evidence(),minutes:d.minutes,last:d.last,fault,days:d.days.filter(r=>r.day>today-days && r.day<=today)};
  }
  return {report,tick,observed(st){try{if(scope?.current())record(classifyProbe(st),false);}catch{fault=true;}},
    configure(minutes){if(![0,1,5,15,30,60].includes(minutes)) throw Error('巡检周期无效');db.update(d=>{d.minutes=minutes;d.last=0;});}};
}
