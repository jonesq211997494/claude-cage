import test from 'node:test';
import assert from 'node:assert/strict';
import {fixture} from './synthetic.mjs';
import {createMonitor,diagnose} from '../monitor.mjs';
import {observation} from '../collab/read-only.mjs';
import {createTimeline} from '../health-timeline.mjs';
const day=86400000;
test('monitor samples passively, never renews evidence, reports unknown separately and tracks recovery',t=>{
  const f=fixture(t);let now=day*1000,active=true;
  const timeline=createTimeline(f.dir,()=>now,f.scope.id);
  const m=createMonitor({...f,clock:()=>now,enabled:()=>active,events:()=>timeline.snapshot().events});
  f.put('collab-state.json',{readOnly:{schema:1,compute:observation('compute','busy',{runningCount:1},now),mount:observation('mount','mounted',{mode:'vps'},now)}});
  m.tick();assert.deepEqual(m.report().days,[]);assert.throws(()=>m.configure(2));m.configure(1);
  timeline.record({sshReady:false,sshFailure:'auth'},33);m.tick();m.tick();assert.equal(m.report().diagnosis.root,'SSH_AUTH');
  now+=60000;m.tick();const d=m.report().days[0];assert.equal(d.incidents,1);assert.deepEqual(d.network,{yes:0,no:1,unknown:1});assert.equal(d.mount.yes,2);assert.equal(d.compute.unknown,1);
  now+=60000;active=false;m.tick();assert.equal(m.report().last,now-60000);
  m.observed({sshReady:true,exitIp:'192.0.2.1',safe:true});assert.equal(m.report().days[0].recoveryMs,120000);
  assert.equal(m.report().groups.mount,'unknown');assert.throws(()=>m.report(1));
  now+=366*day;active=true;m.tick();assert.equal(m.report(365).days.length,1);assert.equal(m.report(365).days[0].network.unknown,1);
  assert.deepEqual(createTimeline(f.dir,()=>now,'other').snapshot().events,[]);
});
test('attribution separates upstream failures, independent authorization and compute activity',()=>{
  const r=diagnose('SSH_HOST_KEY',{mount:'unmounted',compute:'unavailable',authorization:'mismatch'},Array(3).fill({code:'SSH_HOST_KEY'}));assert.equal(r.details.length,4);assert.match(r.advice,/指纹/);
  assert.equal(diagnose('invalid',{}).root,'UNKNOWN');assert.match(diagnose('OK',{compute:'busy'}).details.join(''),/不是网络故障/);
});
test('corrupt monitor records are not overwritten or treated as successful checks',t=>{
  const f=fixture(t),m=createMonitor({...f,events:()=>[],enabled:()=>true});f.put('operations-health-'+f.scope.id+'.json',{schema:2});m.tick();m.observed(null);assert.throws(()=>m.report());
});
