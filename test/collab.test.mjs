import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {createProjection} from '../collab/projection.mjs';
import {identityStore, listBindings, resetBinding} from '../collab/identity.mjs';
import {serve, PreLaunchFailure, TurnFailure} from '../collab/acp-server.mjs';
import {sshTransport, SeatBusyError} from '../collab/ssh-transport.mjs';
import {resolveCollabProject, runWithSeatQueue} from '../collab/cage-acp.mjs';
import {
  writeAccountStatusSnapshot,
  readAccountStatusSnapshot,
  updateAccountQuotaSnapshot,
  writeCollabStateSnapshot,
  readCollabStateSnapshot,
} from '../collab/cage-auth-probe.mjs';
import {acquireProjectWriteLock, findActiveOfficeLocks} from '../collab/write-guard.mjs';
import {EventEmitter} from 'node:events';
import {PassThrough} from 'node:stream';

test('identity slots reject duplicate new, foreign resume, wrong project and missing scope',t=>{
  const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'cage-identity-'));t.after(()=>fs.rmSync(tmp,{recursive:true,force:true}));
  const project=n=>{const p=path.join(tmp,n);fs.mkdirSync(p);return p;};
  const state=path.join(tmp,'state'); const one=identityStore(state,project('one'),'/fixture/one'),two=identityStore(state,project('two'),'/fixture/two');
  const meta={'cage/group':'demo','cage/member':'M1'};
  assert.throws(()=>one({}),/固定成员/);assert(!fs.existsSync(state));
  const id=one({meta});assert.equal(one({meta,resume:true,requested:id}),id);
  assert.throws(()=>one({meta}),/不会覆盖/);assert.throws(()=>one({meta,resume:true,requested:randomUUID()}),/不属于/);
  assert.throws(()=>two({meta,resume:true,requested:id}),/丢失/);assert.notEqual(two({meta}),id);
});

test('Read, Glob and Grep differ, search text, external path and tool output are not published',()=>{
  const sid=randomUUID(),updates=[]; const p=createProjection({sessionId:sid,remoteRoot:'/fixture',update:u=>updates.push(u)});
  p.event({type:'system',subtype:'init',session_id:sid});
  const tools=[['Read',{file_path:'/fixture/notes/虚构.txt'}],['Glob',{pattern:'PRIVATE-GLOB'}],['Grep',{pattern:'PRIVATE-QUERY',path:'/private/folder'}]];
  for(const [i,[name,input]] of tools.entries()){
    const id='id'+i;p.event({type:'assistant',message:{content:[{type:'tool_use',id,name,input}]}});
    p.event({type:'user',message:{content:[{type:'tool_result',tool_use_id:id,is_error:i===2,content:'PRIVATE-BODY'}]}});
  }
  p.event({type:'result',session_id:sid,subtype:'success',result:'done'});p.finish();
  assert.deepEqual(updates.filter(u=>u.sessionUpdate==='tool_call').map(u=>[u.kind,u.title]),[['read','Read · notes/虚构.txt'],['search','Glob · .'],['search','Grep · （项目外）']]);
  assert.deepEqual(updates.filter(u=>u.sessionUpdate==='tool_call_update').map(u=>u.status),['completed','completed','failed']);
  assert(!/PRIVATE|private\/folder/.test(JSON.stringify(updates)));
});

test('different session, missing result and unfinished Read can never be called a success',()=>{
  const sid=randomUUID(),updates=[];const p=createProjection({sessionId:sid,remoteRoot:'/fixture',update:u=>updates.push(u)});
  assert.throws(()=>p.event({type:'system',subtype:'init',session_id:randomUUID()}));
  p.event({type:'system',subtype:'init',session_id:sid});p.event({type:'assistant',message:{content:[{type:'tool_use',name:'Read',id:'r1',input:{file_path:'x'}}]}});
  assert.throws(()=>p.event({type:'result',session_id:sid,subtype:'success',result:'ok'}),/未返回/);
  assert.throws(p.finish,/未收到/);p.interrupt();assert.equal(updates.at(-1).status,'failed');assert.match(updates.at(-1).title,/未确认/);
});

test('Turn 1 pre-launch block preserves UUID without wedging slot; post-launch failure resumes', async t => {
  const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'cage-prelaunch-'));t.after(()=>fs.rmSync(tmp,{recursive:true,force:true}));
  const project=path.join(tmp,'proj'); fs.mkdirSync(project);
  const state=path.join(tmp,'state');
  const seen=[];
  async function invoke(method, params, runTurn) {
    const inp=new PassThrough(), out=new PassThrough();
    const replies=[]; out.on('data',d=>replies.push(...d.toString('utf8').split('\n').filter(Boolean).map(JSON.parse)));
    const rl=serve({project,remoteRoot:'/home/dev/win-mount/proj',stateDir:state,runTurn,input:inp,output:out});
    const send=obj=>inp.write(JSON.stringify({jsonrpc:'2.0',...obj})+'\n');
    send({id:1,method:'initialize',params:{protocolVersion:1}});
    send({id:2,method,params:{cwd:project,mcpServers:[],_meta:{'cage/group':'g1','cage/member':'m1'},...params}});
    await new Promise(r=>setTimeout(r,30));
    const sid=replies.find(m=>m.id===2)?.result?.sessionId;
    assert.ok(sid);
    send({id:3,method:'session/prompt',params:{sessionId:sid,prompt:[{type:'text',text:'hi'}]}});
    await new Promise(r=>setTimeout(r,40));
    inp.end(); rl.close();
    return {sid, promptReply: replies.find(m=>m.id===3)};
  }
  // Turn 1 blocked BEFORE launch -> PreLaunchFailure
  const r1=await invoke('session/new',{},async ({sessionId,resume})=>{seen.push({sessionId,resume});throw new PreLaunchFailure('busy');});
  assert.match(r1.promptReply.error.message,/busy/);
  assert.equal(seen[0].resume,false);

  // Retry via session/resume with same UUID -> remote sees resume:false because Turn 1 never launched!
  const r2=await invoke('session/resume',{sessionId:r1.sid},async ({sessionId,resume,event,onLaunched})=>{
    seen.push({sessionId,resume}); onLaunched();
    event({type:'system',subtype:'init',session_id:sessionId});
    event({type:'result',session_id:sessionId,subtype:'success',result:'ok'});
  });
  assert.equal(r2.sid,r1.sid);
  assert.equal(r2.promptReply.result.stopReason,'end_turn');
  assert.equal(seen[1].resume,false);

  // Turn 2 after launch -> remote MUST receive resume:true
  const r3=await invoke('session/resume',{sessionId:r1.sid},async ({sessionId,resume})=>{
    seen.push({sessionId,resume}); throw new TurnFailure('lost');
  });
  assert.equal(r3.sid,r1.sid);
  assert.equal(seen[2].resume,true);
});

test('listBindings and resetBinding manage Windows local identity slots cleanly', t => {
  const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'cage-bind-mgr-')); t.after(()=>fs.rmSync(tmp,{recursive:true,force:true}));
  const project=path.join(tmp,'proj'); fs.mkdirSync(project);
  const state=path.join(tmp,'state');
  const store=identityStore(state,project,'/home/dev/win-mount/proj');
  const sid1=store({meta:{'cage/group':'gA','cage/member':'M1'}});
  store.markLaunched({'cage/group':'gA','cage/member':'M1'});
  const sid2=store({meta:{'cage/group':'gB','cage/member':'M2'}});

  const list=listBindings(state);
  assert.equal(list.length,2);
  const b1=list.find(x=>x.sessionId===sid1);
  assert.equal(b1.group,'gA');
  assert.equal(b1.member,'M1');
  assert.equal(b1.launched,true);

  const rm1=resetBinding(state,sid1);
  assert.equal(rm1.removed,true);
  assert.equal(listBindings(state).length,1);

  const b2=listBindings(state)[0];
  const rm2=resetBinding(state,b2.key);
  assert.equal(rm2.sessionId,sid2);
  assert.equal(listBindings(state).length,0);
  assert.throws(()=>resetBinding(state,sid1),/未找到/);
});

test('projection streams thinking, Edit/Write redacted titles, subagent tools, and usage/cost', () => {
  const sid=randomUUID(), updates=[];
  const p=createProjection({sessionId:sid,remoteRoot:'/fixture',update:u=>updates.push(u)});
  p.event({type:'system',subtype:'init',session_id:sid});
  p.event({type:'assistant',message:{content:[
    {type:'thinking',thinking:'先检查目标文件'},
    {type:'tool_use',id:'e1',name:'Edit',input:{file_path:'/fixture/src/a.ts',old_string:'SECRET_OLD',new_string:'SECRET_NEW'}},
    {type:'tool_use',id:'w1',name:'Write',input:{file_path:'/fixture/out.md',content:'SECRET_CONTENT'}},
    {type:'tool_use',id:'ag1',name:'Agent',input:{description:'文献核查',prompt:'SECRET_SUB_PROMPT'}},
  ]}});
  // Subagent thinking + tool call + tool result
  p.event({type:'assistant',parent_tool_use_id:'ag1',message:{content:[
    {type:'thinking',thinking:'子代理思考中'},
    {type:'text',text:'SUBAGENT_DRAFT_SHOULD_NOT_BE_FINAL'},
    {type:'tool_use',id:'sub1',name:'Read',input:{file_path:'/fixture/notes/ref.txt'}},
  ]}});
  p.event({type:'user',parent_tool_use_id:'ag1',message:{content:[
    {type:'tool_result',tool_use_id:'sub1',is_error:false,content:'SECRET_SUB_FILE_BODY'},
  ]}});
  p.event({type:'user',message:{content:[
    {type:'tool_result',tool_use_id:'e1',is_error:false,content:'SECRET_EDIT_OK'},
    {type:'tool_result',tool_use_id:'w1',is_error:false,content:'SECRET_WRITE_OK'},
    {type:'tool_result',tool_use_id:'ag1',is_error:false,content:'SECRET_AGENT_OUT'},
  ]}});
  p.event({type:'assistant',message:{content:[{type:'text',text:'修改完成'}]}});
  p.event({type:'result',session_id:sid,subtype:'success',result:'修改完成',total_cost_usd:0.042,usage:{input_tokens:1000,cache_creation_input_tokens:200,output_tokens:350,cache_read_input_tokens:500}});
  const usage=p.finish();

  assert.deepEqual(usage,{inputTokens:1200,outputTokens:350,cachedReadTokens:500});
  assert.deepEqual(updates.filter(u=>u.sessionUpdate==='agent_thought_chunk').map(u=>u.content.text),['先检查目标文件','子代理思考中']);
  assert.deepEqual(
    updates.filter(u=>u.sessionUpdate==='tool_call').map(u=>[u.kind,u.title]),
    [['edit','Edit · src/a.ts'],['edit','Write · out.md'],['other','子代理 · 文献核查'],['read','子代理 · Read · notes/ref.txt']],
  );
  const costUpdate=updates.find(u=>u.sessionUpdate==='usage_update');
  assert.deepEqual(costUpdate,{sessionUpdate:'usage_update',cost:{amount:0.042,currency:'USD'}});
  assert(!/SECRET_|SUBAGENT_DRAFT/.test(JSON.stringify(updates)));
});

test('acp-server negotiates mode ceiling, model/effort config, and returns usage on prompt', async t => {
  const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'cage-acp-cfg-')); t.after(()=>fs.rmSync(tmp,{recursive:true,force:true}));
  const project=path.join(tmp,'proj'); fs.mkdirSync(project);
  const stateRo=path.join(tmp,'state-ro'), stateRw=path.join(tmp,'state-rw');

  async function runSession({maxMode, stateDir, actions}) {
    const inp=new PassThrough(), out=new PassThrough();
    const msgs=[]; out.on('data',d=>msgs.push(...d.toString('utf8').split('\n').filter(Boolean).map(JSON.parse)));
    let captured=null;
    const rl=serve({
      project, remoteRoot:'/home/dev/win-mount/proj', stateDir, maxMode,
      runTurn: async opts => {
        captured=opts;
        opts.onLaunched?.();
        opts.event({type:'system',subtype:'init',session_id:opts.sessionId});
        opts.event({type:'result',session_id:opts.sessionId,subtype:'success',result:'done',total_cost_usd:0.01,usage:{input_tokens:50,output_tokens:20,cache_read_input_tokens:10}});
      },
      input:inp, output:out,
    });
    const send=o=>inp.write(JSON.stringify({jsonrpc:'2.0',...o})+'\n');
    send({id:1,method:'initialize',params:{protocolVersion:1}});
    send({id:2,method:'session/new',params:{cwd:project,mcpServers:[],_meta:{'cage/group':'g1','cage/member':'m1'}}});
    await new Promise(r=>setTimeout(r,30));
    const sid=msgs.find(m=>m.id===2).result.sessionId;
    for (const act of actions(sid)) send(act);
    await new Promise(r=>setTimeout(r,50));
    inp.end(); rl.close();
    return {msgs, captured};
  }

  // Read-only project MUST reject acceptEdits
  const ro=await runSession({
    maxMode:'ro', stateDir:stateRo,
    actions: sid => [{id:3,method:'session/set_mode',params:{sessionId:sid,modeId:'acceptEdits'}}],
  });
  assert.equal(ro.msgs.find(m=>m.id===2).result.modes.availableModes.length,1);
  assert.match(ro.msgs.find(m=>m.id===3).error.message,/只读/);

  // Read-write project accepts acceptEdits + model + effort and returns usage
  const rw=await runSession({
    maxMode:'rw', stateDir:stateRw,
    actions: sid => [
      {id:3,method:'session/set_mode',params:{sessionId:sid,modeId:'acceptEdits'}},
      {id:4,method:'session/set_model',params:{sessionId:sid,modelId:'opus:high'}},
      {id:5,method:'session/set_config_option',params:{sessionId:sid,configId:'effort',value:'xhigh'}},
      {id:6,method:'session/prompt',params:{sessionId:sid,prompt:[{type:'text',text:'edit'}]}},
    ],
  });
  assert.equal(rw.captured.mode,'rw');
  assert.equal(rw.captured.model,'opus');
  assert.equal(rw.captured.effort,'xhigh');
  assert.deepEqual(rw.msgs.find(m=>m.id===6).result,{stopReason:'end_turn',usage:{inputTokens:50,outputTokens:20,cachedReadTokens:10}});
});

test('write-guard blocks Office lock files, rejects concurrent live writer, and cleans stale lock', t => {
  const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'cage-wguard-')); t.after(()=>fs.rmSync(tmp,{recursive:true,force:true}));
  const proj=path.join(tmp,'proj'), locks=path.join(tmp,'locks');
  fs.mkdirSync(proj);
  const officeLock=path.join(proj,'~$样例报告.docx');
  fs.writeFileSync(officeLock,'lock');
  assert.deepEqual(findActiveOfficeLocks(proj),['~$样例报告.docx']);
  assert.throws(()=>acquireProjectWriteLock(locks,proj,'s1'),/正在打开文档/);
  fs.unlinkSync(officeLock);

  const release=acquireProjectWriteLock(locks,proj,'s1');
  assert.throws(()=>acquireProjectWriteLock(locks,proj,'s2'),/正在被另一个协同任务写入/);
  release();

  // Re-acquiring after release succeeds cleanly
  const release2=acquireProjectWriteLock(locks,proj,'s3');
  release2();
});

test('subdirectory inheritance resolves deepest allowlist & live mount and blocks prefix tricks', t => {
  const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'cage-subdir-')); t.after(()=>fs.rmSync(tmp,{recursive:true,force:true}));
  const foo=path.join(tmp,'foo');
  const fooSub=path.join(foo,'pkg','src');
  const fooRoSub=path.join(foo,'readonly-zone','deep');
  const foo2=path.join(tmp,'foo2');
  const deepMount=path.join(foo,'pkg');
  fs.mkdirSync(fooSub,{recursive:true});
  fs.mkdirSync(fooRoSub,{recursive:true});
  fs.mkdirSync(foo2,{recursive:true});

  const allowed=[
    {path:foo,mode:'rw',localExec:true},
    {path:path.join(foo,'readonly-zone'),mode:'ro'},
  ];
  const mounts=[
    {name:'foo',localPath:foo,readOnly:false},
    {name:'pkg-ro',localPath:deepMount,readOnly:true},
  ];

  // Prefix sibling foo2 must NEVER match allowlist foo
  assert.equal(resolveCollabProject(allowed,mounts,foo2),null);

  // Exact root match inherits rw + localExec
  const rRoot=resolveCollabProject(allowed,mounts,foo);
  assert.ok(rRoot);
  assert.equal(rRoot.remoteRoot,'/home/dev/win-mount/foo');
  assert.equal(rRoot.maxMode,'rw');
  assert.equal(rRoot.allowLocalExec,true);

  // Deepest allowlist ancestor (ro) overrides parent rw + localExec
  const rRoSub=resolveCollabProject(allowed,mounts,fooRoSub);
  assert.ok(rRoSub);
  assert.equal(rRoSub.remoteRoot,'/home/dev/win-mount/foo/readonly-zone/deep');
  assert.equal(rRoSub.maxMode,'ro');
  assert.equal(rRoSub.allowLocalExec,false);

  // Deepest live mount (pkg-ro, readOnly:true) wins and caps maxMode to ro
  const rDeepMount=resolveCollabProject(allowed,mounts,fooSub);
  assert.ok(rDeepMount);
  assert.equal(rDeepMount.remoteRoot,'/home/dev/win-mount/pkg-ro/src');
  assert.equal(rDeepMount.maxMode,'ro');
  assert.equal(rDeepMount.allowLocalExec,false);

  // Legacy string allowlist entries still work as ro + localExec:false
  const rLegacy=resolveCollabProject([foo],[{name:'foo',localPath:foo,readOnly:false}],fooRoSub);
  assert.ok(rLegacy);
  assert.equal(rLegacy.remoteRoot,'/home/dev/win-mount/foo/readonly-zone/deep');
  assert.equal(rLegacy.maxMode,'ro');
  assert.equal(rLegacy.allowLocalExec,false);

  // Depth > 16 segments under /home/dev/win-mount/ is rejected
  let cur=foo;
  for (let i=1;i<=16;i++) cur=path.join(cur,`d${i}`);
  fs.mkdirSync(cur,{recursive:true});
  assert.equal(resolveCollabProject(allowed,[{name:'foo',localPath:foo,readOnly:false}],cur),null);
});

test('sshTransport handles SeatBusyError per holder, localExec handshake, and Phase 2 images', async () => {
  const cfg={connectionMode:'vps',vmUser:'dev',vmIp:'127.0.0.1',sshKey:'/fake/key',sshPort:22};
  const sid=randomUUID();

  function makeMockSpawn(responder) {
    return () => {
      const child=new EventEmitter();
      child.stdout=new PassThrough();
      child.stdin=new PassThrough();
      child.killed=false;
      let closed=false;
      const closeOnce=(code)=>{ if (!closed) { closed=true; child.stdout.end(); child.emit('close',code); } };
      child.closeOnce=closeOnce;
      child.kill=()=>{ child.killed=true; setImmediate(()=>closeOnce(1)); };
      const received=[];
      let buf='';
      child.stdin.on('data',chunk=>{
        buf+=chunk.toString('utf8');
        let idx;
        while ((idx=buf.indexOf('\n'))!==-1) {
          const line=buf.slice(0,idx).trim();
          buf=buf.slice(idx+1);
          if (!line) continue;
          const msg=JSON.parse(line);
          received.push(msg);
          setImmediate(()=>responder(msg,child,received));
        }
      });
      return child;
    };
  }

  // Holder-specific SeatBusyError messages
  const cases=[
    ['collab',/另一个协同任务/],
    ['pty',/终端会话/],
    ['desktop',/Claude Desktop/],
    ['local-vm',/本地 VM/],
    ['unknown',/其他会话/],
  ];
  for (const [holder,re] of cases) {
    const run=sshTransport(cfg,'/home/dev/win-mount/proj',{
      spawnImpl: makeMockSpawn((msg,child)=>{
        if (msg.op==='acquire') {
          child.stdout.write(JSON.stringify({type:'blocked',reason:'busy',holder})+'\n');
          child.stdout.end();
          child.emit('close',0);
        }
      }),
    });
    await assert.rejects(
      ()=>run({sessionId:sid,resume:false,mode:'ro',prompt:'hi',signal:new AbortController().signal,event:()=>{}}),
      err=>{
        assert.ok(err instanceof SeatBusyError);
        assert.ok(err instanceof PreLaunchFailure);
        assert.equal(err.holder,holder);
        assert.match(err.message,re);
        return true;
      },
    );
  }

  // local_exec_denied blocked reason
  const runDenied=sshTransport(cfg,'/home/dev/win-mount/proj',{
    spawnImpl: makeMockSpawn((msg,child)=>{
      if (msg.op==='acquire') {
        assert.equal(msg.localExec,true);
        child.stdout.write(JSON.stringify({type:'blocked',reason:'local_exec_denied'})+'\n');
        child.stdout.end();
        child.emit('close',0);
      }
    }),
  });
  await assert.rejects(
    ()=>runDenied({sessionId:sid,resume:false,mode:'rw',localExec:true,prompt:'run',signal:new AbortController().signal,event:()=>{}}),
    err=>err instanceof PreLaunchFailure && /本机算力/.test(err.message),
  );

  // Ready mismatch on localExec fails closed BEFORE sending prompt
  let sawPromptOnMismatch=false;
  const runMismatch=sshTransport(cfg,'/home/dev/win-mount/proj',{
    spawnImpl: makeMockSpawn((msg,child)=>{
      if (msg.op==='acquire') {
        child.stdout.write(JSON.stringify({type:'ready',v:1,project:'/home/dev/win-mount/proj',sessionId:sid,resume:false,mode:'rw',localExec:false})+'\n');
        child.stdout.end();
        child.emit('close',0);
      } else if (msg.op==='prompt') {
        sawPromptOnMismatch=true;
      }
    }),
  });
  await assert.rejects(
    ()=>runMismatch({sessionId:sid,resume:false,mode:'rw',localExec:true,prompt:'run',signal:new AbortController().signal,event:()=>{}}),
    err=>err instanceof PreLaunchFailure,
  );
  assert.equal(sawPromptOnMismatch,false);

  // Happy path passes localExec:true and Phase 2 images
  let capturedPromptPacket=null;
  const imgData=Buffer.from('\x89PNG\r\n\x1a\nfake','binary').toString('base64');
  const runOk=sshTransport(cfg,'/home/dev/win-mount/proj/sub',{
    spawnImpl: makeMockSpawn((msg,child)=>{
      if (msg.op==='acquire') {
        assert.equal(msg.localExec,true);
        assert.equal(msg.project,'/home/dev/win-mount/proj/sub');
        child.stdout.write(JSON.stringify({type:'ready',v:1,project:'/home/dev/win-mount/proj/sub',sessionId:sid,resume:false,mode:'rw',localExec:true})+'\n');
      } else if (msg.op==='prompt') {
        capturedPromptPacket=msg;
        child.stdout.write(JSON.stringify({type:'event',sessionId:sid,event:{type:'system',subtype:'init',session_id:sid}})+'\n');
        child.stdout.write(JSON.stringify({type:'done',sessionId:sid})+'\n');
        child.stdout.end();
        child.emit('close',0);
      }
    }),
  });
  const events=[];
  await runOk({
    sessionId:sid,resume:false,mode:'rw',localExec:true,prompt:'check image',
    images:[{mimeType:'image/png',data:imgData}],
    signal:new AbortController().signal,
    event:e=>events.push(e),
  });
  assert.equal(events.length,1);
  assert.deepEqual(capturedPromptPacket.images,[{mimeType:'image/png',data:imgData}]);
});

test('runWithSeatQueue retries collab holder, fails fast for pty/desktop/local-vm, and aborts immediately', async () => {
  // 1. Collab holder queues and succeeds on 3rd attempt
  let attempts=0;
  const waits=[];
  const res=await runWithSeatQueue(
    async ()=>{
      attempts++;
      if (attempts<3) throw new SeatBusyError('collab','busy');
      return 'ok';
    },
    {signal:new AbortController().signal,onQueueWait:info=>waits.push(info)},
    {maxWaitMs:5000,baseDelayMs:10,jitterMs:5},
  );
  assert.equal(res,'ok');
  assert.equal(attempts,3);
  assert.equal(waits.length,2);

  // 2. Non-collab holders fail fast immediately on attempt 1
  for (const holder of ['pty','desktop','local-vm']) {
    let tries=0;
    await assert.rejects(
      ()=>runWithSeatQueue(
        async ()=>{ tries++; throw new SeatBusyError(holder,`held by ${holder}`); },
        {signal:new AbortController().signal},
        {maxWaitMs:5000,baseDelayMs:10,jitterMs:5},
      ),
      err=>err instanceof SeatBusyError && err.holder===holder,
    );
    assert.equal(tries,1);
  }

  // 3. Aborting during queue wait rejects immediately with PreLaunchFailure
  const ac=new AbortController();
  const started=Date.now();
  setTimeout(()=>ac.abort(),25);
  await assert.rejects(
    ()=>runWithSeatQueue(
      async ()=>{ throw new SeatBusyError('collab','busy'); },
      {signal:ac.signal},
      {maxWaitMs:30_000,baseDelayMs:5000,jitterMs:0},
    ),
    err=>err instanceof PreLaunchFailure,
  );
  assert.ok(Date.now()-started<1500,'abort should cancel sleep immediately');

  // 4. Timeout stops waiting cleanly
  let timedTries=0;
  await assert.rejects(
    ()=>runWithSeatQueue(
      async ()=>{ timedTries++; throw new SeatBusyError('collab','busy'); },
      {signal:new AbortController().signal},
      {maxWaitMs:30,baseDelayMs:15,jitterMs:0},
    ),
    err=>err instanceof SeatBusyError && /超时/.test(err.message),
  );
  assert.ok(timedTries>=1);
});

test('acp-server supports acceptEdits+localExec 3rd tier, fable model, and multi-modal images', async t => {
  const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'cage-acp-v2-')); t.after(()=>fs.rmSync(tmp,{recursive:true,force:true}));
  const project=path.join(tmp,'proj'); fs.mkdirSync(project);

  const validPngB64=Buffer.from([0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a,0x00,0x00,0x00,0x0d]).toString('base64');

  async function runAcp({maxMode,allowLocalExec,stateName,actions}) {
    const inp=new PassThrough(), out=new PassThrough();
    const msgs=[]; out.on('data',d=>msgs.push(...d.toString('utf8').split('\n').filter(Boolean).map(JSON.parse)));
    let captured=null;
    const rl=serve({
      project,remoteRoot:'/home/dev/win-mount/proj',stateDir:path.join(tmp,stateName),
      maxMode,allowLocalExec,
      runTurn: async opts=>{
        captured=opts;
        opts.onLaunched?.();
        opts.event({type:'system',subtype:'init',session_id:opts.sessionId});
        opts.event({type:'result',session_id:opts.sessionId,subtype:'success',result:'ok'});
      },
      input:inp,output:out,
    });
    const send=o=>inp.write(JSON.stringify({jsonrpc:'2.0',...o})+'\n');
    send({id:1,method:'initialize',params:{protocolVersion:1}});
    send({id:2,method:'session/new',params:{cwd:project,mcpServers:[],_meta:{'cage/group':'g1','cage/member':'m1'}}});
    await new Promise(r=>setTimeout(r,30));
    const sid=msgs.find(m=>m.id===2).result.sessionId;
    for (const act of actions(sid)) send(act);
    await new Promise(r=>setTimeout(r,50));
    inp.end(); rl.close();
    return {msgs,captured};
  }

  // rw without allowLocalExec rejects 3rd tier
  const rNoLe=await runAcp({
    maxMode:'rw',allowLocalExec:false,stateName:'st1',
    actions:sid=>[{id:3,method:'session/set_mode',params:{sessionId:sid,modeId:'acceptEdits+localExec'}}],
  });
  assert.equal(rNoLe.msgs.find(m=>m.id===1).result.agentCapabilities.promptCapabilities.image,true);
  assert.ok(rNoLe.msgs.find(m=>m.id===2).result.models.availableModels.some(m=>m.modelId==='fable'));
  assert.equal(rNoLe.msgs.find(m=>m.id===2).result.modes.availableModes.length,2);
  assert.match(rNoLe.msgs.find(m=>m.id===3).error.message,/未授权本机算力/);

  // rw + allowLocalExec exposes 3rd tier, accepts fable + multi-modal prompt
  const rLe=await runAcp({
    maxMode:'rw',allowLocalExec:true,stateName:'st2',
    actions:sid=>[
      {id:3,method:'session/set_mode',params:{sessionId:sid,modeId:'acceptEdits+localExec'}},
      {id:4,method:'session/set_model',params:{sessionId:sid,modelId:'fable'}},
      {id:5,method:'session/prompt',params:{sessionId:sid,prompt:[
        {type:'text',text:'line 1'},
        {type:'image',mimeType:'image/png',data:validPngB64},
        {type:'text',text:'line 2'},
      ]}},
    ],
  });
  assert.equal(rLe.msgs.find(m=>m.id===2).result.modes.availableModes.length,3);
  assert.equal(rLe.msgs.find(m=>m.id===3).result.currentModeId,'acceptEdits+localExec');
  assert.equal(rLe.captured.mode,'rw');
  assert.equal(rLe.captured.localExec,true);
  assert.equal(rLe.captured.model,'fable');
  assert.equal(rLe.captured.prompt,'line 1\nline 2');
  assert.equal(rLe.captured.images.length,1);
  assert.equal(rLe.captured.images[0].mimeType,'image/png');

  // Switching back to acceptEdits resets localExec to false; image-only prompt works
  const rReset=await runAcp({
    maxMode:'rw',allowLocalExec:true,stateName:'st3',
    actions:sid=>[
      {id:3,method:'session/set_mode',params:{sessionId:sid,modeId:'acceptEdits+localExec'}},
      {id:4,method:'session/set_mode',params:{sessionId:sid,modeId:'acceptEdits'}},
      {id:5,method:'session/prompt',params:{sessionId:sid,prompt:[{type:'image',mimeType:'image/png',data:validPngB64}]}},
    ],
  });
  assert.equal(rReset.captured.mode,'rw');
  assert.equal(rReset.captured.localExec,false);
  assert.equal(rReset.captured.prompt,'');
  assert.equal(rReset.captured.images.length,1);

  // Rejects > 5 images and disallowed MIME
  const rBadImg=await runAcp({
    maxMode:'ro',allowLocalExec:false,stateName:'st4',
    actions:sid=>[
      {id:3,method:'session/prompt',params:{sessionId:sid,prompt:[{type:'image',mimeType:'image/svg+xml',data:validPngB64}]}},
    ],
  });
  assert.match(rBadImg.msgs.find(m=>m.id===3).error.message,/不支持的图片格式/);

  const rTooMany=await runAcp({
    maxMode:'ro',allowLocalExec:false,stateName:'st5',
    actions:sid=>[
      {id:3,method:'session/prompt',params:{sessionId:sid,prompt:Array.from({length:6},()=>({type:'image',mimeType:'image/png',data:validPngB64}))}},
    ],
  });
  assert.match(rTooMany.msgs.find(m=>m.id===3).error.message,/最多附带 5 张/);
});

test('cage-auth-probe preserves quota & seat snapshots, merges quota, and writes non-secret collab-state', t => {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'cage-snap-v2-')); t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));

  const s1=writeAccountStatusSnapshot(dir,{
    ok:true,
    activeId:'work',
    loggedIn:true,
    email:'dev@example.com',
    seat:{anyBusy:true,collabBusy:true,holder:'collab',secretToken:'NO_LEAK'},
  });
  assert.equal(s1.seat.holder,'collab');
  assert.equal(s1.seat.anyBusy,true);

  const s2=updateAccountQuotaSnapshot(dir,{
    supported:true,
    fiveHourPercent:42.5,
    fiveHourResetsAt:'2026-12-07T20:00:00Z',
    sevenDayPercent:18,
    sevenDayResetsAt:'2026-12-14T00:00:00Z',
    fetchedAt:1700000000000,
    accessToken:'sk-ant-SECRET-QUOTA-TOKEN',
  });
  assert.equal(s2.loggedIn,true);
  assert.equal(s2.email,'dev@example.com');
  assert.equal(s2.quota.fiveHourPercent,42.5);
  assert.equal(fs.readFileSync(path.join(dir,'account-status.json'),'utf8').includes('SECRET-QUOTA-TOKEN'),false);

  // Subsequent status write for SAME activeId without quota MUST preserve quota
  const s3=writeAccountStatusSnapshot(dir,{ok:true,activeId:'work',loggedIn:true,email:'dev@example.com'});
  assert.equal(s3.quota.fiveHourPercent,42.5);
  assert.equal(readAccountStatusSnapshot(dir).quota.sevenDayPercent,18);

  // Switching to DIFFERENT activeId without quota drops old account's quota
  const s4=writeAccountStatusSnapshot(dir,{ok:true,activeId:'default',loggedIn:true,email:'main@example.com'});
  assert.equal(s4.quota,undefined);

  // writeCollabStateSnapshot merges atomically, adds updatedAt, strips secrets, keeps token counts
  const c1=writeCollabStateSnapshot(dir,{mounted:true,mountCount:2,apiKey:'sk-secret-1',usage:{inputTokens:123,authToken:'nope'}});
  assert.equal(c1.mounted,true);
  assert.equal(c1.usage.inputTokens,123);
  assert.equal(c1.apiKey,undefined);
  assert.equal(c1.usage.authToken,undefined);
  assert.equal(typeof c1.updatedAt,'number');

  const c2=writeCollabStateSnapshot(dir,{localExecReady:true});
  assert.equal(c2.mounted,true);
  assert.equal(c2.localExecReady,true);
  const loadedState=readCollabStateSnapshot(dir);
  assert.equal(loadedState.mountCount,2);
  assert.equal(loadedState.localExecReady,true);
  const rawState=fs.readFileSync(path.join(dir,'collab-state.json'),'utf8');
  assert.equal(rawState.includes('sk-secret-1'),false);
});
