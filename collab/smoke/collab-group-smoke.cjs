// Run with: node group-smoke.cjs <AgentCollab checkout> <TypeScript 5.x package dir>
// Uses the real group service + ACP subprocess + renderer reducer, not a desktop profile or model.
const fs = require('node:fs'), path = require('node:path'), os = require('node:os'), assert = require('node:assert/strict');
const [repo, compiler] = process.argv.slice(2);
const ts = require(path.resolve(compiler));
require.extensions['.ts'] = (mod, file) => mod._compile(ts.transpileModule(fs.readFileSync(file,'utf8'),{ compilerOptions: { target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS,esModuleInterop:true }}).outputText,file);
const base = fs.mkdtempSync(path.join(os.tmpdir(),'cage-collab-test-'));
const data = path.join(base,'app'), project = path.join(base,'project');
for(const d of [data,project]) fs.mkdirSync(d);
for(const k of Object.keys(process.env)) if (/TOKEN|API_KEY|AUTH_|^CLAUDE|^ANTHROPIC/i.test(k)) delete process.env[k];
// Edge needs Windows' genuine known-folder locations; it will still use a new private browser profile.
const browserEnv=Object.fromEntries(['LOCALAPPDATA','APPDATA','USERPROFILE','HOME'].filter(k=>process.env[k]).map(k=>[k,process.env[k]]));
Object.assign(process.env,{ HOME:base,USERPROFILE:base,APPDATA:base,LOCALAPPDATA:base,AGENT_COLLAB_DATA:data,NPM_CONFIG_USERCONFIG:path.join(base,'empty.npmrc') });
const {AppService} = require(path.resolve(repo,'src/core/service.ts'));
const sid='x-cage-claude', spare='x-spare', body='fictional fixture body NOT for timeline';
const definition={ id:sid, name:'Cage-Claude', kind:'acp', command:process.execPath, args:[path.resolve(__dirname,'fixtures/collab-acp.mjs'),base,project], env:{CAGE_PINNED_MEMBER:'1'} };
const calls = () => fs.existsSync(path.join(base,'calls')) ? fs.readFileSync(path.join(base,'calls'),'utf8').trim().split('\n').map(JSON.parse) : [];
const mode = m=>fs.writeFileSync(path.join(base,'mode'),m);
fs.writeFileSync(path.join(base,'虚构说明.txt'),body);
fs.writeFileSync(path.join(data,'settings.json'),JSON.stringify({nativeAgents:[],customAgents:[definition,{id:spare,name:'备用',kind:'acp',command:'unused',args:[]}],memory:{enabled:false},staffGrowth:{enabled:false}}));
let spareCalls=0, svc;
const start=async()=>{ svc=new AppService({dataDir:data,cliHome:base,flushMs:5,drivers:{[spare]:{id:spare,detect:async()=>({id:spare,installed:true,loggedIn:true}),run:async()=>{spareCalls++;return {ok:true,text:'unexpected fallback'};}}}}); await svc.init(); };
const group=()=>svc.createGroup({name:'虚构协作',cwd:project,style:'auto',members:[{id:'one',agent:sid,permission:'read',label:'Cage-Claude'},{id:'two',agent:sid,permission:'read',label:'第二位'}],options:{failover:true},reporter:null});
async function turn(g,who='Cage-Claude',m='ok') {
  mode(m); const prev=(await svc.getGroup(g)).events.at(-1)?.seq ?? 0;
  await svc.sendGroupMessage(g,`@${who} 仅处理虚构文件`);
  const until = Date.now()+12000;
  do { const d=await svc.getGroup(g);const ev=d.events.filter(e=>e.seq>prev);
    if(m==='cancel' && ev.some(e=>e.type==='turn.event' && e.event.type==='tool' && e.event.status==='running') && d.summary.status!=='idle') await svc.cancelGroupTask(g);
    if(d.summary.status==='idle' && ev.some(e=>e.type==='group.task'&&e.kind==='direct'&&e.state!=='start')) return ev;
    await new Promise(r=>setTimeout(r,20));
  } while(Date.now()<until);
  throw Error('project group turn timeout');
}
const parts=ev=>ev.filter(e=>e.type==='turn.event' && e.event.type==='tool').map(e=>e.event);
function end(ev) {assert.equal(ev.filter(e=>e.type==='turn.start').length,1);return ev.find(e=>e.type==='turn.end');}
(async()=>{try {
  await start(); const g=await group(); await svc.getAgents(); assert.equal(calls().length,0);
  let id;
  for(let n=1;n<=32;n++) {
    if(n===17){await svc.shutdown(2000);await start();}
    const ev=await turn(g);const last=end(ev);assert.equal(last?.ok,true,last?.error);assert.equal(last.text,`fixture turn ${n}`);
    id ??= last.sessionId; assert.equal(last.sessionId,id);const tools=parts(ev);assert.deepEqual(tools.map(x=>x.status),['running','done']);assert.equal(tools[0].id,tools[1].id);assert.equal(tools[1].title,'Read · 虚构说明.txt');assert.equal(tools[1].output,undefined);
  }
  assert.deepEqual(calls().map(r=>r.resume),Array.from({length:32},(_,i)=>i>0));
  const timeline=(await svc.getGroup(g)).events;assert(!JSON.stringify(timeline).includes(body));
  const {emptyView,applyEvents}=require(path.resolve(repo,'src/renderer/src/timeline.ts'));
  const cards=Object.values(applyEvents(emptyView(g),timeline).turns).flatMap(t=>t.parts.filter(p=>p.kind==='tool'));
  assert.equal(cards.length,32);assert(cards.every(p=>p.title==='Read · 虚构说明.txt' && p.status==='done' && !p.output));
  if(process.argv[4])await require('./fixtures/collab-renderer.cjs')({repo,svc,groupId:g,screenshot:process.argv[4],browserEnv});
  console.log('PASS 32 direct mentions, 32 ACP subprocesses, one ID; service restarted after turn 16; 32 paired Read records, no tool body');
  const id2=end(await turn(g,'第二位')).sessionId, id3=end(await turn(await group())).sessionId;
  assert.equal(new Set([id,id2,id3]).size,3);console.log('PASS isolation for two seats and two groups using the same project directory');
  assert.deepEqual(parts(await turn(g,'Cage-Claude','missing-file')).map(x=>x.status),['running','failed']);
  {const before=calls().length;const cancelled=end(await turn(g,'Cage-Claude','cancel'));assert.equal(cancelled.cancelled,true);assert.equal(calls().length,before+1);assert.equal(spareCalls,0);console.log('PASS cancellation reached ACP during an active read without replay');}
  for(const m of ['gate-blocked','disconnect','lost-session']) {const before=calls().length;if(m==='lost-session')fs.unlinkSync(path.join(base,id+'.turn'));const ev=await turn(g,'Cage-Claude',m);assert.equal(end(ev).ok,false);assert.equal(calls().length,before+1);assert.equal(calls().at(-1).sessionId,id);assert.equal(calls().at(-1).resume,true);assert.equal(spareCalls,0);}
  console.log('PASS failed Read / blocked preflight / stream disconnect / lost remote session: no fallback, fresh session or replay');
} finally {await svc?.shutdown(2000);fs.rmSync(base,{recursive:true,force:true});}})().catch(e=>{console.error(e);process.exitCode=1;});
