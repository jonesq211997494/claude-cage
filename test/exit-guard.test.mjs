import test from 'node:test';
import assert from 'node:assert/strict';
import {exitWhenIdle,hasActiveJobs} from '../exit-guard.mjs';
const seat = {anyBusy:false,collabBusy:false,ptyClaudeBusy:false,desktopRunning:false,desktopStarting:false,strayClaudeRunning:false,localVmActive:false};
const setup = () => ({mode:'vps', policy:'shutdown', blocked:()=>false, readSeat:async()=>seat, readJobs:async()=>[], vmRunning:async()=>true, commit:async()=>true});

test('unknown, inconsistent and busy seats cannot trigger window-close cleanup',async()=>{
  let commits=0;
  for (const value of [null,{anyBusy:false},{...seat,unknown:true},{...seat,desktopPids:[1]},...Object.keys(seat).map(k=>({...seat,[k]:true}))]) {
    assert.equal(await exitWhenIdle({...setup(),readSeat:async()=>value,commit:()=>++commits}),false);
  }
  assert.equal(commits,0);
});
test('late UI activity, transfers, jobs and failed probes veto exit before cleanup',async()=>{
  let calls=0;
  const base={...setup(),commit:()=>{calls++;return true;}};
  for(const key of ['readJobs','readSeat']) {
    let busy=false;
    assert.equal(await exitWhenIdle({...base,blocked:()=>busy,[key]:async()=>{busy=true;return base[key]();}}),false);
    assert.equal(await exitWhenIdle({...base,[key]:async()=>{throw Error('unknown');}}),false);
  }
  for(const jobs of [null,[null],[{}],[{status:'running',stopState:'unconfirmed'}],[{status:'killed',busy:true}]]) {
    assert.ok(hasActiveJobs(jobs));assert.equal(await exitWhenIdle({...base,readJobs:()=>jobs}),false);
  }
  assert.equal(await exitWhenIdle({...base,mode:'vmware',vmRunning:()=>null}),false);
  assert.equal(await exitWhenIdle({...base,policy:'keep'}),false);
  assert.equal(calls,0);
});
test('exit only completes after an acknowledged cleanup, with VMware policy preserved',async()=>{
  assert.equal(await exitWhenIdle(setup()),true);
  assert.equal(await exitWhenIdle({...setup(),commit:async()=>false}),false);
  const seen=[];
  for(const policy of ['suspend','shutdown','signal'])assert.equal(await exitWhenIdle({...setup(),mode:'vmware',policy,commit:async(...args)=>{seen.push(args);return true;}}),true);
  assert.deepEqual(seen,[[true,'suspend'],[true,'shutdown'],[false,'signal']]);
});
