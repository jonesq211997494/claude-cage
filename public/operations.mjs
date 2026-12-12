// Independent local controls. No operation is retried after an ambiguous reply.
const el=(tag,text,cls)=>{const n=document.createElement(tag);if(text!=null)n.textContent=text;if(cls)n.className=cls;return n;};
const note=text=>el('p',text,'op-note');
function button(text,action){
  const b=el('button',text,'btn sm');b.type='button';
  b.onclick=async()=>{b.disabled=true;try{await action();}catch(e){alert(e.message||'结果未确认，请刷新核对，不要重复提交。');}finally{b.disabled=false;}};
  return b;
}
function row(...items){const n=el('div',null,'op-row');n.append(...items);return n;}
function select(label,items,value){
  const n=el('select',null,'input');n.setAttribute('aria-label',label);
  for(const [k,v] of items)n.add(new Option(v,k));if(value!=null)n.value=String(value);return n;
}
function field(label,value='',placeholder=''){
  const n=el('input',null,'input');n.placeholder=placeholder||label;n.setAttribute('aria-label',label);n.value=value;return n;
}
function table(labels,rows){
  const box=el('div',null,'op-scroll'),t=el('table');box.append(t);
  const h=t.createTHead().insertRow();for(const l of labels)h.append(el('th',l));
  const body=t.createTBody();for(const cells of rows){const tr=body.insertRow();for(const v of cells)tr.insertCell().append(v??'—');}
  return box;
}
function modal(title,content,confirmText){
  const d=el('dialog',null,'op-dialog'),submit=button(confirmText,()=>d.close('yes'));
  d.append(el('h3',title),content,row(button('取消',()=>d.close()),submit));document.body.append(d);
  return new Promise(resolve=>{d.onclose=()=>{d.remove();resolve(d.returnValue==='yes');};d.showModal();});
}
async function signed(r,target){
  const block=el('div'),out=el('textarea'),input=el('textarea');
  out.readOnly=true;out.value=r.challenge;out.rows=4;out.onfocus=()=>out.select();input.rows=5;input.maxLength=1024;input.placeholder='粘贴手机签名 JSON';
  block.append(note(target),note('请在已核验的手机离线页面核对连接短码、操作和截止时间。请求 120 秒内有效。'),out,input);
  if(!await modal('手机二次确认',block,'核对签名'))return null;
  let proof;try{proof=JSON.parse(input.value);}catch{throw Error('签名格式无效');}
  if(proof?.id!==r.id||typeof proof.publicKey!=='string'||Date.now()>=r.end)throw Error('请求不匹配或已过期');
  const bytes=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(proof.publicKey));
  const fingerprint=Array.from(new Uint8Array(bytes),b=>b.toString(16).padStart(2,'0')).join('').slice(0,24);
  if(!confirm(`${target}\n设备指纹：${fingerprint}\n请与手机显示逐字核对，确认在此电脑提交？`))return null;
  return {proof,fingerprint,confirmed:true};
}
export async function allowProject(api,body){
  const send=b=>api('/api/collab/allow',{method:'POST',body:JSON.stringify(b)});
  const r=await send(body);if(!r.request)return r;
  const receipt=await signed(r.request,`${r.project} · 读写和本机算力${body.autoMount?'，含挂载':''}`);
  return receipt?send({...body,...receipt}):{ok:false,error:'已取消审批'};
}
async function metadata(r={}){
  const box=el('div'),fields={};
  for(const [k,label] of Object.entries({name:'实验名称',group:'分组',note:'非敏感备注',params:'数值参数 JSON',metrics:'数值指标 JSON'})){
    const n=field(label,['params','metrics'].includes(k)?JSON.stringify(r[k]??{}):r[k]??'');
    const l=el('label',label);l.append(n);box.append(l);fields[k]=n;
  }
  const archive=el('input');archive.type='checkbox';archive.checked=!!r.archived;box.append(row(archive,'归档'));
  if(!await modal(r.id?'编辑实验':'新建手动计划',box,'保存'))return null;
  const data={id:r.id,archived:archive.checked};for(const [k,n] of Object.entries(fields))data[k]=['params','metrics'].includes(k)?JSON.parse(n.value):n.value;
  return data;
}
function exportJSON(rows){
  const a=el('a');a.download='cage-experiments.json';a.href=URL.createObjectURL(new Blob([JSON.stringify(rows,null,2)],{type:'application/json'}));a.click();setTimeout(()=>URL.revokeObjectURL(a.href),1000);
}
function experimentPanel(panel,call){
  const search=field('筛选名称、分组或状态'),filter=select('归档范围',[[0,'未归档'],[1,'已归档'],[2,'全部']]);
  const list=el('div');let rows=[],visible=[];
  const labels={planned:'手动计划',completed:'完成',unconfirmed:'未确认',failed:'失败',killed:'已停止',timeout:'超时'};
  const pairs=m=>Object.entries(m??{}).map(([k,v])=>`${k}=${v}`).join('，')||'—';
  function render(){
    visible=rows.filter(r=>(filter.value==='2'||Number(!!r.archived)===Number(filter.value))&&[r.name,r.group,r.status,labels[r.status],r.id].join(' ').toLowerCase().includes(search.value.trim().toLowerCase()));
    list.replaceChildren(visible.length?table(['实验 / 分组','状态 / 耗时','参数','指标','GPU 空闲/总量 MiB','备注','操作'],visible.map(r=>{
      const buttons=[button('编辑',()=>edit(r))];
      if(r.status==='planned'){
        if(rows.indexOf(r)>0)buttons.push(button('上移',()=>load('up',{id:r.id})));
        buttons.push(button('移除',()=>confirm('仅删除这条计划？')&&load('remove',{id:r.id,confirmed:true})));
      }
      return [[r.name||r.id,r.group,r.project].filter(Boolean).join(' · '),[labels[r.status]||'未知',r.finishedAt?((r.finishedAt-r.startedAt)/1000).toFixed(1)+' 秒':''].join(' '),pairs(r.params),pairs(r.metrics),r.gpus?.map(g=>`${g.freeMiB??'?'}/${g.totalMiB??'?'}`).join('，')||'未知',r.note||'—',row(...buttons)];
    })):note('没有符合条件的记录。'));
  }
  async function load(action='list',body){const r=await call('experiments',action,body);rows=r.rows;render();}
  async function edit(r){const data=await metadata(r);if(data)await load(r?'edit':'plan',data);}
  search.oninput=filter.onchange=render;
  panel.append(el('h3','GPU 实验对照'),note('计划不会自动执行。记录保留最近 500 项；显存为任务结束附近的缓存观测，不代表峰值。'),row(search,filter,button('新建计划',()=>edit()),button('刷新记录',()=>load()),button('导出筛选结果',()=>exportJSON(visible))),list);
  return ()=>load().catch(()=>list.replaceChildren(note('实验记录不可用，请核对连接和存储。')));
}
function historyPanel(panel,call,api){
  const body=el('div');let generation=0;
  const clear=()=>{generation++;body.replaceChildren();};
  async function load(){
    clear();const g=generation,s=await call('history-share','list');if(g!==generation)return;
    const targets=select('目标账号',s.targets.map(id=>[id,id])),choices=select('选择会话',[]);let sessions=[];
    body.append(note('当前账号：'+s.active),row(targets,button('读取当前会话列表',async()=>{
      const d=await api('/api/cli/sessions');if(!Array.isArray(d.sessions))throw Error('无法读取会话列表');
      sessions=d.sessions.filter(r=>r.projectKey&&!r.isLive);choices.replaceChildren();
      sessions.forEach((r,i)=>choices.add(new Option(`${r.title||r.projectKey} · ${r.sessionId}`,i)));
    }),choices,button('预览共享文本',async()=>{
      const session=sessions[choices.value];if(!session||!targets.value)throw Error('请先选择目标账号和会话');
      const p=await call('history-share','preview',{fromId:s.active,toId:targets.value,project:session.projectKey,session:session.sessionId});if(g!==generation)return;
      const box=el('div');box.append(note('仅共享以下文本，可能含敏感内容；请完整核对。内容变化需重新授权。'),el('pre',p.text));
      if(await modal(`从 ${s.active} 共享给 ${p.toId}`,box,'确认共享')&&g===generation){await call('history-share','confirm',{id:p.id,confirmed:true});await load();}
    })));
    for(const r of s.grants){
      const own=r.fromId===s.active;
      body.append(row(`${r.fromId} → ${r.toId} · ${r.project} · ${r.session}`,own?button('撤销',async()=>{
        if(confirm('撤销这条只读共享？')){await call('history-share','revoke',{id:r.id,confirmed:true});await load();}
      }):button('只读查看',async()=>{
        const p=await call('history-share','view',{id:r.id});if(g===generation)await modal('只读会话',el('pre',p.text),'关闭');
      })));
    }
  }
  panel.append(el('h3','单会话只读共享'),note('仅限全局共享已关闭且席位空闲时。不会切换账号、合并目录或保存正文。'),button('核对账号与共享',load),body);
  return clear;
}
function maintenancePanels(panel,call){
  const health=el('div'),device=el('div'),updates=el('div');let days=30;
  async function devices(){
    const data=await call('devices','list');
    const toggle=button(data.required?'关闭强制审批':'启用强制审批',async()=>{
      const b={required:!data.required,confirmed:true};
      if(!confirm('更改该连接的算力授权审批要求？启用前请配对备用设备，丢失全部设备将无法关闭。'))return;
      const r=await call('devices','require',b);
      if(r.challenge){const receipt=await signed(r,'关闭本机算力二次审批');if(!receipt)return;await call('devices','require',{...b,...receipt});}
      await devices();
    });
    const pair=button('配对手机',async()=>{const r=await call('devices','pair');const receipt=await signed(r,'配对此手机，不授予执行权');if(receipt){await call('devices','register',receipt);await devices();}});
    pair.disabled=data.required;toggle.disabled=!data.devices.length;
    device.replaceChildren(el('h3','手机二次审批'),note('将安装包内 public/phone.html 通过可信方式单独交给手机，在安全上下文中使用。不要开放电脑端口。'),row(pair,toggle,`已配对 ${data.devices.length} 台 · ${data.required?'强制审批':'未启用'}`));
    for(const id of data.devices)device.append(row(id,button('撤销设备',async()=>{if(confirm('撤销设备 '+id+'？')){await call('devices','revoke',{id,confirmed:true});await devices();}})));
  }
  async function report(){
    const r=await call('monitor','report',{days});
    const period=select('统计区间',[7,30,90,365].map(x=>[x,`最近 ${x} 天`]),days);
    period.onchange=()=>{days=Number(period.value);refresh();};
    const minutes=select('只读巡检',[0,1,5,15,30,60].map(x=>[x,x?`每 ${x} 分钟`:'关闭巡检']),r.minutes);
    const sum=pick=>r.days.reduce((n,d)=>n+pick(d),0),count=sum(d=>d.recoveries);
    const stats=Object.entries({network:'网络',mount:'挂载',compute:'算力'}).map(([k,label])=>{const yes=sum(d=>d[k].yes),no=sum(d=>d[k].no);return [label,yes,no,sum(d=>d[k].unknown),yes+no,yes+no?(100*yes/(yes+no)).toFixed(1)+'%':'—'];});
    const notify=button(r.notifications.enabled?'关闭完成通知':'开启完成通知',async()=>{
      if(!r.notifications.enabled&&!confirm('仅向配置的企业微信群发送新完成实验的短码和状态？'))return;
      await call('monitor','notify',{enabled:!r.notifications.enabled,confirmed:true});await report();
    });notify.disabled=!r.wecom.notifications&&!r.notifications.enabled;
    health.replaceChildren(el('h3','故障归因与长期观测'),note(`${r.diagnosis.root} · ${r.diagnosis.advice} ${r.diagnosis.details.join(' ')}`),
      row(period,minutes,button('保存巡检',async()=>{await call('monitor','configure',{minutes:Number(minutes.value)});await report();})),
      note('巡检仅采样现有证据，不发起连接。未知不计入有效次数；正常占比不是在线时长。'),
      table(['类别','正常','异常','未知','有效次数','正常占比'],stats),
      note(`观测到网络故障 ${sum(d=>d.incidents)} 次，恢复 ${count} 次，平均恢复间隔 ${count?Math.round(sum(d=>d.recoveryMs)/count/1000)+' 秒':'—'}。最近巡检：${r.last?new Date(r.last).toLocaleString():'暂无'}${r.fault?' · 存储异常':''}`),
      row(`企业微信查询：${r.wecom.callback?'监听中':r.wecom.failed?'启动失败':'未启用'} · 通知回执：${r.notifications.last||'暂无'}`,notify));
    const file=field('签名清单文件');file.type='file';file.accept='.json';const result=el('pre');
    updates.replaceChildren(el('h3','组件更新'),note(r.updates?'可选择签名清单，或不选文件以检查已配置的 HTTPS 来源。不下载或安装程序。':'未配置发布公钥，无法验证更新。'),row(file,button('检查更新',async()=>{
      result.textContent='';const f=file.files[0];if(f?.size>700000)throw Error('清单过大');
      const data=await call('updates','check',f?{packet:JSON.parse(await f.text())}:{});
      const state={available:'有新版本',older:'旧版本，不升级',incompatible:'不兼容',conflict:'同版本内容冲突',current:'已是此版本'};
      result.textContent=[`${data.version} · ${state[data.state]}`,`ZIP SHA-256：${data.archiveSha256}`,...Object.entries(data.changed).map(([k,v])=>`${k} (${v.length})：${v.join('、')||'无变化'}`)].join('\n');
    })),result);
  }
  function refresh(){report().catch(()=>health.replaceChildren(note('无法读取统计，请检查连接与本地存储。')));devices().catch(()=>device.replaceChildren(note('审批状态未知，请检查设备存储。')));}
  panel.append(row(button('刷新本地观测与设备',refresh)),health,device,updates);return refresh;
}
export function installOperations(api){
  const call=async(area,action,b={})=>{
    const r=await api(`/api/operations/${area}/${action}`,{method:'POST',body:JSON.stringify(b)});
    if(!r.ok)throw Error(r.error||'操作未确认');return r;
  };
  const panel=id=>document.getElementById(id);
  const load=experimentPanel(panel('experimentsPanel'),call),refresh=maintenancePanels(panel('operationsPanel'),call),clear=historyPanel(panel('historyPanel'),call,api);
  return {open(name){clear();if(name==='storage')load();if(name==='diagnostics')refresh();},clearHistory:clear,allow:b=>allowProject(api,b)};
}
