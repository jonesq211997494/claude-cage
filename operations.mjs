import fs from 'node:fs';
import path from 'node:path';
import {createDevices} from './devices.mjs';
import {createMonitor} from './monitor.mjs';
import {completionQueue,createExperiments} from './experiments.mjs';
import {createWecom} from './wecom.mjs';
import {createHistoryShare,historyReader} from './history-share.mjs';
import {discover} from './updates.mjs';
import {withSettingsLock} from './connection-policy.mjs';

// Capture opt-in integration settings before creating any child processes.
export function takeOptions(env){
  const take=name=>{const v=env[name];delete env[name];return v;};
  const config=Object.fromEntries(['corp','agent','token','aes','users','port','bot'].map(k=>[k,take('CAGE_WECOM_'+k.toUpperCase())]));
  return {config,url:take('CAGE_UPDATE_URL'),key:take('CAGE_UPDATE_PUBLIC_KEY')};
}
export function localRequest(req,port,write=false){
  const h=req.headers;
  if(!h||![`127.0.0.1:${port}`,`localhost:${port}`].includes(h.host))return false;
  if((write||h.origin!==undefined)&&h.origin!=='http://'+h.host)return false;
  return !h['sec-fetch-site']||['same-origin','none'].includes(h['sec-fetch-site']);
}
export async function jsonRequest(req,limit=32768){
  if(req.method!=='POST'||req.headers['content-type']?.split(';')[0].trim().toLowerCase()!=='application/json')throw Error('需要 JSON 请求');
  const chunks=[];let n=0;
  for await(const chunk of req){if((n+=chunk.length)>limit)throw Error('请求超限');chunks.push(chunk);}
  let body;
  try{body=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks)));}catch{}
  if(!body||Array.isArray(body)||typeof body!=='object')throw Error('请求格式无效');
  return body;
}
export function createOperations({dir,scope,events,enabled,status,sshRun,options,manifest}){
  const active=()=>!!scope?.current()&&enabled();
  const requireActive=()=>{if(!active())throw Error('许可或当前连接无法确认');};
  const monitor=createMonitor({dir,scope,events,enabled:active});
  const devices=createDevices(dir,scope), experiments=createExperiments(dir,scope);
  const wecom=createWecom({config:options.config,status:()=>monitor.report(7),enabled:active});
  const queue=completionQueue(dir,scope,wecom.notify);
  const history=createHistoryShare({dir,scope,status,current:active,read:historyReader(sshRun)});
  let timer;
  function start(){
    if(timer||!active())return;
    wecom.start();
    timer=setInterval(()=>{
      if(!scope.current()||!enabled()){stop();return;}
      monitor.tick();
      if(wecom.capabilities().notifications)queue.drain(experiments.terminal).catch(()=>{});
    },15000);timer.unref();
  }
  function stop(){clearInterval(timer);timer=null;wecom.stop();}
  async function handle(area,action,b){
    requireActive();
    switch(area){
      case 'devices':return withSettingsLock(dir,'collab-projects.lock',()=>devices.manage(action,b));
      case 'experiments':return experiments.handle(action,b);
      case 'history-share':return withSettingsLock(dir,'account-changes.lock',()=>history.handle(action,b));
      case 'monitor':{
        if(action==='configure')monitor.configure(b.minutes);
        else if(action==='notify'){
          if(b.enabled===true&&(!wecom.capabilities().notifications||b.confirmed!==true))throw Error('通知未配置或未确认');
          queue.configure(b.enabled);
        }else if(action!=='report')break;
        return {...monitor.report(b.days),wecom:wecom.capabilities(),notifications:queue.status(),updates:!!options.key};
      }
      case 'updates':if(action==='check'){
        try{
          const current=manifest();
          const result=await discover(current,{url:options.url,key:options.key,packet:b.packet});
          requireActive();return result;
        }catch{throw Error('请核对当前安装、更新签名公钥、有效期与来源');}
      }break;
    }
    throw Error('未知操作');
  }
  return {start,stop,handle,observed:monitor.observed,historyBusy:()=>history.busy()||fs.existsSync(path.join(dir,'account-changes.lock')),
    authorize(project,expected,b){requireActive();return devices.authorize(project,expected,b);}};
}
