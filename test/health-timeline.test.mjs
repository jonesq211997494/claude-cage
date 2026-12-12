import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createTimeline, classifyProbe, optionalScore, mountSummary} from '../health-timeline.mjs';
import {createDoctorAndMcp} from '../cage-doctor-mcp.mjs';
import {sourceMap,inspectBuild,fingerprint} from '../build-info.mjs';
function dir(t) { const root=fs.mkdtempSync(path.join(os.tmpdir(),'cage-report-')); t.after(()=>fs.rmSync(root,{recursive:true,force:true})); return root; }
const pass = {sshReady:true, safe:true, exitIp:'192.0.2.1',claudeLoggedIn:true,claudeEmail:'secret@example.com',accountId:'secret',token:'secret'};

test('timeline exports allowlisted scalars and retains first failure until a verified recovery',t=>{
  const root=dir(t); let now=Date.now(); const timeline=createTimeline(root,()=>now);
  timeline.record(pass, 5);const good=now++;
  timeline.record({...pass,sshReady:false,sshFailure:'auth'},6); now++;
  timeline.record({...pass,exitIp:'',latencyMs:'secret'},7);
  const s = createTimeline(root,()=>now).snapshot();
  assert.equal(s.events.length,3); assert.equal(s.lastSuccess,good); assert.equal(s.firstFailure.code,'SSH_AUTH');
  assert.doesNotMatch(JSON.stringify(s),/secret|192\.0\.2\.1|token/);
  timeline.record(pass,1);assert.equal(timeline.snapshot().firstFailure,null);
  now+=15*86400000;assert.deepEqual(timeline.snapshot().events,[]);
});
test('persisted history is bounded and re-filtered on read',t=>{
  const root=dir(t),at=Date.now();
  fs.writeFileSync(path.join(root,'health-timeline-v1.json'),JSON.stringify([...Array(600).fill({at,code:'OK',s:'secret'}),{at,code:'secret'}]));
  const s=createTimeline(root).snapshot(); assert.equal(s.events.length,511);assert.doesNotMatch(JSON.stringify(s),/secret/);
});
test('SSH timeouts, probe timeouts and environment rejection are distinct',()=>{
  assert.equal(classifyProbe({timedOut:true,sshReady:false}),'SSH_TIMEOUT');
  assert.equal(classifyProbe({timedOut:true,sshReady:true,healthIssue:'probe-incomplete'}),'PROBE_TIMEOUT');
  assert.equal(classifyProbe({...pass,safe:false}),'ENV_REJECTED');
  assert.equal(classifyProbe({...pass,exitIp:''}),'EGRESS_UNVERIFIED');
});
test('an old daemon cannot verify a mount from tunnel liveness alone',()=>{
  assert.equal(mountSummary({running:true, mounted:true, tunnelUp:true}).mounted,null);
  assert.equal(mountSummary({running:true,keepMounted:false,tunnelUp:false}).standby,true);
});
test('only the fresh, identified daemon can confirm a remote mount',()=>{
  const ok={running:true,instanceId:'one',state:'mounted',mounted:true,tunnelUp:true,remoteMounted:true,expiresAt:Date.now()+60000};
  assert.equal(mountSummary(ok).mounted,true);
  for (const delta of [{busy:true},{unknown:true},{legacy:true},{instanceId:''},{expiresAt:1},{remoteMounted:null}]) assert.equal(mountSummary({...ok,...delta}).mounted,null);
  assert.equal(mountSummary({...ok,mounted:false,remoteMounted:false,state:'tunnel'}).mounted,false);
  assert.equal(mountSummary({running:false,unknown:true}).running,null);
});
test('optional check does not block, duplicate or reuse stale scores across hosts',async()=>{
  let calls=0; const get=optionalScore();const probe=async()=>({ok:true,stdout:String(++calls)});
  const ip='192.0.2.1';assert.equal(get('a',ip,probe),'');assert.equal(get('a',ip,probe),'');
  await new Promise(resolve=>setImmediate(resolve));assert.equal(get('a',ip,probe),'1');assert.equal(get('b',ip,probe),'');
  assert.equal(get('a','bad input',probe),'');
});
test('failed deep check cannot show a clean host or idle seat, or offer a mount rebuild',async()=>{
  const dm=createDoctorAndMcp({isVmRunning:async()=>true,getConnMode:()=> 'vps',collectStatus:async()=>({sshReady:true,healthIssue:'probe-incomplete'}),
    sshRun:async()=>({ok:false,stdout:'{}'}),accountManager:{getStatus:async()=>null},getMountDaemonStatus:async()=>null,
    loadLiveMounts:()=>[{name:'one'}],readWinProxyCleanStatus:async()=>({winProxyClean:true}),inspectLocalVmTraces:()=>({knownHostsEntries:0,vmLogFiles:0,tempFiles:0})});
  const r=await dm.runDoctor();assert.equal(r.ok,false);assert.equal(r.score,null);
  for (const id of ['dbus_leaks','seat_locks','live_mount','claude_auth','exit_ip','fonts']) {
    const check=r.checks.find(x=>x.id===id);assert.equal(check.status,'unknown');assert.equal(check.fixAction,undefined);
  }
});
test('source fingerprint ignores browser and project data and detects changes',t=>{
  const root=dir(t);fs.writeFileSync(path.join(root,'package.json'),'{"version":"1.2.0"}');
  fs.writeFileSync(path.join(root,'.projects.json'),'private');fs.mkdirSync(path.join(root,'.app-profile'));
  fs.writeFileSync(path.join(root,'.app-profile','private.mjs'),'private');
  const files=sourceMap(root);assert.deepEqual(Object.keys(files),['package.json']);
  fs.writeFileSync(path.join(root,'release-manifest.json'),JSON.stringify({files,version:'1.2.0',fingerprint:fingerprint(files)}));
  assert.equal(inspectBuild(root).verified,true);fs.writeFileSync(path.join(root,'server.mjs'),'changed');assert.equal(inspectBuild(root).verified,false);
});
