import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {fixture} from './synthetic.mjs';
import {createHistoryShare,historyReader} from '../history-share.mjs';
const req={fromId:'default',toId:'second',project:'-home-dev-projects-example',session:'00000000-1111-2222-3333-444444444444'};
function setup(t){
  const f=fixture(t),seat=Object.fromEntries(['anyBusy','collabBusy','ptyClaudeBusy','desktopRunning','desktopStarting','strayClaudeRunning','localVmActive'].map(k=>[k,false]));
  const state={ok:true,seat,accountRevision:'r1',activeId:'default',sharedHistory:false,accounts:[{id:'default',createdAt:1},{id:'second',createdAt:2}]};
  const data={now:10000,text:'fixture-private-content',reads:0};
  const h=createHistoryShare({...f,current:()=>true,clock:()=>data.now,status:async()=>state,read:async spec=>{data.reads++;assert.equal(spec.session,req.session);return data.text;}});
  return {...f,state,data,handle:h.handle};
}
test('only the intended account can read the unchanged reviewed projection; no contents persisted and revocation is effective',async t=>{
  const f=setup(t),{handle,state,data}=f;
  const {id,text}=await handle('preview',req);assert.equal(text,data.text);
  await handle('confirm',{id,confirmed:true});await assert.rejects(handle('confirm',{id,confirmed:true}));
  assert.doesNotMatch(fs.readFileSync(f.file('history-share-'+f.scope.id+'.json'),'utf8'),/private-content/);
  await assert.rejects(handle('view',{id}));state.activeId='second';state.accountRevision='r2';
  assert.equal((await handle('view',{id})).text,text);data.text='changed';await assert.rejects(handle('view',{id}));data.text=text;
  state.accounts[1].createdAt++;await assert.rejects(handle('view',{id}));state.accounts[1].createdAt--;
  state.activeId='default';await handle('revoke',{id,confirmed:true});state.activeId='second';await assert.rejects(handle('view',{id}));
});
test('history rejects wrong account, paths, global sharing and unknown or busy seat before reading',async t=>{
  const {handle,data,state}=setup(t);
  for(const patch of [{project:'..'},{project:'../private'},{session:'../x'},{toId:'default'},{toId:'missing'},{fromId:'second'}])await assert.rejects(handle('preview',{...req,...patch}));
  state.sharedHistory=true;await assert.rejects(handle('preview',req));state.sharedHistory=false;
  state.seat.anyBusy=true;await assert.rejects(handle('preview',req));delete state.seat.anyBusy;await assert.rejects(handle('preview',req));assert.equal(data.reads,0);
});
for(const kind of ['timeout','revision','content','connection'])test('history refuses stale preview: '+kind,async t=>{
  const {handle,data,state,put}=setup(t);const {id}=await handle('preview',req);
  if(kind==='timeout')data.now+=120000;if(kind==='revision')state.accountRevision='changed';if(kind==='content')data.text='changed';if(kind==='connection')put('app-config.json',{});
  await assert.rejects(handle('confirm',{id,confirmed:true}));
});
test('history reader passes a bounded encoded request through the transition lock, never raw paths',async()=>{
  let command;const read=historyReader(async c=>{command=c;return {ok:true,stdout:'"fixture"'};});assert.equal(await read(req),'fixture');
  assert.match(command,/^flock -n -o .*transition.lock python3 -I/);assert.ok(!command.includes(req.project));assert.deepEqual(JSON.parse(Buffer.from(command.split(' ').at(-1),'base64')),req);
});
