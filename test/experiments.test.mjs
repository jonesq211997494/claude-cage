import test from 'node:test';
import assert from 'node:assert/strict';
import {fixture} from './synthetic.mjs';
import {jobRecorder,createExperiments,completionQueue} from '../experiments.mjs';
const job={id:'job_123_abcdef',startedAt:1000,localCwd:'synthetic-private-project',command:'private-command',busy:true,status:'running'};
const done={...job,busy:false,status:'completed',finishedAt:2000,stopState:null};
test('experiment start is not a live proof; only confirmed stop is final; no raw command or folder',t=>{
  const f=fixture(t),record=jobRecorder(f.dir),e=createExperiments(f.dir);
  record('start',job);record('finish',{...done,status:'killed',stopState:'unknown'});
  assert.equal(e.list()[0].status,'unconfirmed');assert.deepEqual(e.terminal(),[]);
  record('finish',{...done,status:'killed',stopState:'confirmed'},{gpus:[{memoryTotal:'4096 MiB',memoryFree:'1024 MiB'}]});
  record('finish',done);assert.equal(e.terminal()[0].status,'killed');assert.equal(e.terminal()[0].gpus[0].freeMiB,1024);
  e.handle('edit',{id:job.id,name:'测试',metrics:{acc:0.92},archived:true});
  const rows=createExperiments(f.dir).list();assert.equal(rows[0].metrics.acc,0.92);assert.doesNotMatch(JSON.stringify(rows),/private/);
  f.put('app-config.json',{connectionMode:'vmware'});assert.throws(e.list);assert.deepEqual(createExperiments(f.dir).list(),[]);
});
test('plans reorder without launching and reject nonnumeric metrics',t=>{
  const e=createExperiments(fixture(t).dir);
  e.handle('plan',{name:'A'});e.handle('plan',{name:'B'});const id=e.list()[1].id;
  e.handle('up',{id});assert.equal(e.list()[0].id,id);assert.throws(()=>e.handle('edit',{id,name:'B',metrics:{loss:'x'}}));
  e.handle('remove',{id,confirmed:true});assert.equal(e.list().length,1);assert.deepEqual(e.terminal(),[]);
});
for(const result of ['unknown','sent','rejected'])test('completion is claimed before delivery and never replayed on restart: '+result,async t=>{
  const f=fixture(t);let calls=0,now=1500;
  const make=()=>completionQueue(f.dir,f.scope,async text=>{calls++;assert.doesNotMatch(text,/private|job_/);assert.equal(make().status().last,'unknown');if(result==='unknown') throw Error('timeout');return {ok:result==='sent',rejected:result==='rejected'};},()=>now);
  const queue=make();await queue.drain(()=>[done]);assert.equal(calls,0);queue.configure(true);now=3000;
  const load=()=>[{...done,id:'job_1_aaaaaa',finishedAt:1250},done];
  await Promise.all([queue.drain(load),queue.drain(load)]);await make().drain(load);assert.equal(calls,1);assert.equal(make().status().last,result);
});
