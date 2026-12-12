import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { randomUUID } from 'node:crypto';
import { atomicSettings, canChangeConnection, connectionKey, connectionUpdate, emptyMappings, parseConnection, pinConnection, policyCompatible, readSettings, withSettingsLock } from '../connection-policy.mjs';
import { cachedAuth, pinProject, runWithSeatQueue } from '../collab/cage-acp.mjs';
import { writeAccountStatusSnapshot } from '../collab/cage-auth-probe.mjs';
import { commitProjects, parseMounts, parseProjects, withProjectUpdate } from '../collab/project-policy.mjs';
import { getProjectExecPolicy, setProjectExecDenied } from '../local-exec-bridge.mjs';
import { PreLaunchFailure } from '../collab/acp-server.mjs';
import { sshTransport, SeatBusyError } from '../collab/ssh-transport.mjs';

// All filesystem inputs belong to this test. The mock transport uses only PassThrough streams.
const opts = {mode:'rw',localExec:true};
const status = () => ({ok:true,running:true,instanceId:'fixture',execPolicy:1,connectionMatches:true,
  busy:false,unknown:false,state:'mounted',mounted:true,remoteMounted:true,tunnelUp:true,expiresAt:Date.now()+15000});
function fixture(t) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(),'cage-policy-'));
  t.after(() => fs.rmSync(base,{recursive:true,force:true}));
  const file = n => path.join(base,n);
  const put = (n,data) => fs.writeFileSync(file(n),JSON.stringify(data));
  const config = {connectionMode:'vps',vmIp:'example.invalid',vmUser:'dev',sshKey:file('absent.key'),sshPort:22};
  const project = file('synthetic'); fs.mkdirSync(project);
  const entry = {path:project,...opts};
  const mount = {localPath:project,name:'synthetic',readOnly:false};
  put('app-config.json',config); put('collab-projects.json',[entry]); put('live-mounts.json',[mount]);
  return {base,file,put,entry,config,project,mount};
}

test('pin compares the complete connection, not UI preferences; corruption and loss fail closed',t => {
  const {file,put,config} = fixture(t);
  const name = 'app-config.json';
  const pin = pinConnection(file(name));
  assert.equal(pin.matches(),true);
  put(name,{...config,exitPolicy:'keep',sshPort:'22'});
  assert.equal(pin.matches(),true);
  const extra={localVmIp:'secondary.invalid',localVmKey:file('secondary.key')};
  assert.equal(connectionKey(config),connectionKey({...config,localVmIp:'',localVmKey:''}));
  assert.notEqual(connectionKey(config),connectionKey({...config,...extra}));
  assert.equal(connectionKey({...config,...extra,localVmIp:'-bad'}),null);
  for (const change of [extra,{vmIp:'other.invalid'},{vmUser:'other'},{sshKey:'other'},{sshPort:23},{vmxPath:'other'},{vmrunExe:'other'},{connectionMode:'vmware'}]) {
    put(name,{...config,...change}); assert.equal(pin.matches(),false);
  }
  fs.writeFileSync(file(name),'{'); assert.equal(pin.matches(),false);
  fs.unlinkSync(file(name)); assert.equal(pin.matches(),false);
  assert.equal(pinConnection(file(name)).matches(),false);
});

test('UI and pinned readers validate stored identity before adding defaults, with BOM support',t => {
  const {file,put,config} = fixture(t);
  const name = 'app-config.json';
  const bytes = '﻿'+JSON.stringify(config);
  fs.writeFileSync(file(name),bytes);
  assert.deepEqual(parseConnection(bytes),config);
  assert.equal(pinConnection(file(name)).matches(),true);
  for (const key of ['connectionMode','vmIp','vmUser','sshKey']) {
    const incomplete = {...config}; delete incomplete[key];
    put(name,incomplete);
    assert.throws(() => parseConnection(readSettings(file(name))));
    assert.equal(pinConnection(file(name)).matches(),false);
  }
  assert.deepEqual(parseConnection('{"connectionMode":"vmware"}'),{connectionMode:'vmware'});
});

test('bad port, host, user or key are not connection identities',t => {
  const {config} = fixture(t);
  for (const sshPort of [false,true,null,0,-1,1.2,65536,'1e2',' 22',[22]]) assert.equal(connectionKey({...config,sshPort}),null);
  for (const change of [{vmIp:'-x'},{vmIp:'a\nb'},{vmUser:'root'},{sshKey:'  '},{connectionMode:'other'}]) assert.equal(connectionKey({...config,...change}),null);
});

test('settings form rejects invalid inputs and cannot inherit an endpoint on a mode switch', t => {
  const {config} = fixture(t);
  const vm = {...config, connectionMode:'vmware', vmIp:'vm.invalid', vmUser:'guest', sshKey:'vm.key'};
  const form = {connectionMode:'vps', vmIp:config.vmIp, sshKey:config.sshKey, sshPort:'22'};
  assert.equal(connectionKey(connectionUpdate(vm,form)), connectionKey(config));
  assert.equal(connectionKey(connectionUpdate(config,{exitPolicy:'keep'})), connectionKey(config));
  for (const k of ['sshPort','vmIp','sshKey']) {
    const missing = {...form}; delete missing[k];
    assert.equal(connectionUpdate(vm,missing),null);
    assert.equal(connectionUpdate(config,{[k]:''}),null);
    assert.equal(connectionUpdate(config,{[k]:null}),null);
  }
  for (const patch of [null,[],{connectionMode:'other'},{vmIp:[config.vmIp]},{vmUser:'root'},
    {sshKey:false},{sshPort:'1e2'},{sshPort:' 22'},{sshPort:65536},{sshPort:[22]}]) {
    assert.equal(connectionUpdate(config,patch),null);
  }
});

test('boot lock cannot be stolen or removed by a previous writer; stale save cannot overwrite new bytes', async t => {
  const {base,file} = fixture(t);
  const lock = 'mount-daemon.starting';
  await withSettingsLock(base,lock,async () => {
    await assert.rejects(withSettingsLock(base,lock,() => assert.fail()),{code:'EEXIST'});
    fs.writeFileSync(file(lock),'replacement');
  });
  assert.equal(readSettings(file(lock)),'replacement');
  const target = file('app-config.json');
  const before = readSettings(target);
  const written = atomicSettings(target,before,{connectionMode:'vmware'});
  assert.throws(() => atomicSettings(target,before,{}));
  assert.equal(readSettings(target),written);
  assert.ok(!fs.readdirSync(base).some(x => x.endsWith('.tmp')));
});

test('mappings, malformed tables and unknown authorization are not empty', t => {
  const {base,file,put,entry,mount} = fixture(t);
  assert.equal(emptyMappings(base),false);
  put('live-mounts.json',[]); assert.equal(emptyMappings(base),false);
  put('collab-projects.json',[]); assert.equal(emptyMappings(base),true);
  fs.writeFileSync(file('live-mounts.json'),'{'); assert.equal(emptyMappings(base),false);
  for (const raw of [{},[mount,mount],[{...mount,name:'..'}],[{...mount,readOnly:'false'}]]) assert.throws(() => parseMounts(JSON.stringify(raw)));
  for (const raw of [{},[entry,entry],[{...entry,mode:'ro'}],[{...entry,localExec:1}]]) assert.throws(() => parseProjects(JSON.stringify(raw)));
  assert.deepEqual(parseProjects(JSON.stringify([entry.path])),[{path:entry.path,mode:'ro',localExec:false}]);
});

test('retarget requires a confirmed stop and idle seat; initial absence is a distinct case', async () => {
  const idle = {anyBusy:false,collabBusy:false,ptyClaudeBusy:false,desktopRunning:false,desktopStarting:false,strayClaudeRunning:false,localVmActive:false};
  const stopped = {running:false,canStart:true,state:'stopped'};
  const defaults = {busy:()=>false,readDaemon:async()=>stopped,readSeat:async()=>idle};
  assert.equal(await canChangeConnection(defaults),true);
  let queried = false;
  assert.equal(await canChangeConnection({...defaults,initial:true,readDaemon:()=>({...stopped,state:'unknown',unknown:true,absent:true}),readSeat:()=>{queried=true;}}),true);
  assert.equal(queried,false);
  for (const st of [null,status(),{...stopped,unknown:true},{...stopped,canStart:false},{...stopped,running:true}]) {
    assert.equal(await canChangeConnection({...defaults,readDaemon:()=>st}),false);
  }
  for (const seat of [null,{}, {...idle,ok:'false'},{...idle,claudeCliPids:[1]},{...idle,localVmActive:true}]) {
    assert.equal(await canChangeConnection({...defaults,readSeat:()=>seat}),false);
  }
  for (const stage of ['readDaemon','readSeat']) {
    let active = false;
    assert.equal(await canChangeConnection({...defaults,busy:()=>active,[stage]:()=>{active=true;return defaults[stage]();}}),false);
  }
});

test('protocol rejects absent, legacy, expired, future or wrong-owner evidence', () => {
  assert.equal(policyCompatible(status()),true);
  for (const change of [{legacy:true},{running:false},{execPolicy:'1'},{connectionMatches:1},{instanceId:' '},{expiresAt:Date.now()},{expiresAt:Date.now()+90000}]) {
    assert.equal(policyCompatible({...status(),...change}),false);
  }
});

test('ACP discovery is read-only, identity-free and limited to the local 10-second observation',t => {
  const {base,file} = fixture(t);
  const unknown = {ok:false,loggedIn:null,checkedAt:null};
  assert.deepEqual(cachedAuth(base),unknown);
  const checkedAt = Date.now()-100;
  writeAccountStatusSnapshot(base,{loggedIn:true,checkedAt,activeId:'synthetic',email:'synthetic@example.invalid'});
  const before = fs.readdirSync(base);
  const bytes = readSettings(file('collab-state.json'));
  assert.deepEqual(cachedAuth(base,checkedAt+9999),{ok:true,loggedIn:true,checkedAt});
  assert.deepEqual(cachedAuth(base,checkedAt+10000),unknown);
  assert.deepEqual(cachedAuth(base,checkedAt-1),unknown);
  assert.deepEqual(fs.readdirSync(base),before);
  assert.equal(readSettings(file('collab-state.json')),bytes);
});

test('ACP cannot reuse replaced daemon, downgraded mapping, revoked entry or changed connection', t => {
  const {base,project,put,entry,mount,config} = fixture(t);
  const guard = pinProject(base,project);
  guard.checkOwner(opts,status(),'fixture');
  for (const change of [{instanceId:'different'},{busy:true},{remoteMounted:false},{connectionMatches:false},{state:'standby'},{unknown:true}]) {
    assert.throws(()=>guard.checkOwner(opts,{...status(),...change},'fixture'),PreLaunchFailure);
  }
  for (const [name,changed,original] of [['live-mounts.json',[{...mount,readOnly:true}],[mount]],['collab-projects.json',[],[entry]],
    ['collab-projects.json',[{...entry,localExec:false}],[entry]],['app-config.json',{...config,sshPort:23},config]]) {
    put(name,changed); assert.throws(()=>guard.check(opts),PreLaunchFailure); put(name,original);
  }
  setProjectExecDenied(base,project,true);
  assert.throws(()=>guard.check(opts),PreLaunchFailure);
  assert.equal(pinProject(base,project).initial.allowLocalExec,false);
});

test('seat queue rechecks local authorization before another attempt',async t => {
  const {base,project,put} = fixture(t);
  const guard = pinProject(base,project);
  let attempts = 0;
  const timer = setTimeout(()=>{},2000);
  try {
    await assert.rejects(runWithSeatQueue(turn=>{
      guard.check(turn); attempts++; throw new SeatBusyError('collab');
    },{...opts,onQueueWait:()=>put('collab-projects.json',[])},{baseDelayMs:1,jitterMs:0,maxWaitMs:1500}),err => err instanceof PreLaunchFailure && !(err instanceof SeatBusyError));
    assert.equal(attempts,1);
  } finally { clearTimeout(timer); }
});

test('nonboolean ready, abort or revocation during handoff stops before prompt, images and launch mark',{timeout:5000},async t => {
  const {base,project,config} = fixture(t);
  const guard = pinProject(base,project);
  for (const [localExec,action] of [['false'],[1],[undefined],[true,'abort'],[true,'revoke']]) {
    const sent = [];
    const controller = new AbortController();
    let launched = false, checked = false;
    const spawnImpl = () => {
      const child = new EventEmitter(); child.stdin = new PassThrough(); child.stdout = new PassThrough();
      child.kill = () => { if (child.killed) return; child.killed = true; child.stdout.end(); child.emit('close',1); };
      child.stdin.on('data',bytes => {
        const packet = JSON.parse(bytes); sent.push(packet);
        // Like child-process stdout, deliver a response on a subsequent turn.
        if (packet.op === 'acquire') setImmediate(() => {
          child.stdout.write(JSON.stringify({...packet,type:'ready',localExec})+'\n');
        });
        else child.kill();
      });
      return child;
    };
    const transport = sshTransport(config,guard.initial.remoteRoot,{spawnImpl});
    await assert.rejects(transport({...opts,sessionId:randomUUID(),resume:false,prompt:'synthetic',images:['synthetic'],
      signal:controller.signal,beforePrompt:async () => {
        checked = true;
        await new Promise(resolve => setImmediate(resolve));
        if (action === 'abort') controller.abort();
        if (action === 'revoke') setProjectExecDenied(base,project,true);
        guard.check(opts);
      },onLaunched:()=>{launched=true;}}),PreLaunchFailure);
    assert.equal(checked,localExec === true);
    assert.deepEqual(sent.map(x=>x.op),['acquire']); assert.equal(launched,false);
    assert.equal('text' in sent[0] || 'images' in sent[0],false);
  }
});

test('UI and CLI share exclusion and preserve denial on lost sync and unrelated changes',async t => {
  const {base,project,file} = fixture(t);
  const current = () => true;
  let calls = 0;
  const run = syncRemote => withProjectUpdate(base,current,(list,expected)=>commitProjects({base,current,list,expected,project,grant:false,readDaemon:status,syncRemote}));
  setProjectExecDenied(base,project,true);
  await assert.rejects(run(async list => {
    assert.equal(list[0].localExec,false); calls++;
    await assert.rejects(withProjectUpdate(base,current,()=>assert.fail()),{code:'EEXIST'});
    await assert.rejects(withSettingsLock(base,'live-mounts.lock',()=>assert.fail()),{code:'EEXIST'});
    throw Error('lost ack');
  }),/lost ack/);
  assert.equal(calls,1);
  assert.equal(parseProjects(readSettings(file('collab-projects.json')))[0].localExec,true);
  assert.ok(getProjectExecPolicy(base).blocked.includes(project));
  const committed = await run(list=>list);
  assert.equal(committed.localAllowed[0].localExec,false);
  assert.equal(committed.remoteAllowed[0].localExec,false);
});

test('project update will not commit on changed instance, changed mapping or external edit',async t => {
  for (const failure of ['instance','mapping','table','connection','legacy']) {
    const {base,project,file,put} = fixture(t);
    let calls = 0;
    const current = () => !(calls && failure==='connection');
    const readDaemon = () => ({...status(),instanceId:calls && failure==='instance' ? 'other':'fixture',legacy:failure==='legacy'});
    const syncRemote = () => {
      calls++;
      if (failure==='mapping') put('live-mounts.json',[]);
      if (failure==='table') put('collab-projects.json',[project]);
      return [];
    };
    await assert.rejects(withProjectUpdate(base,current,(_,expected)=>commitProjects({base,current,list:[],project,expected,grant:false,readDaemon,syncRemote})));
    assert.equal(calls,failure==='legacy'?0:1);
    const remaining = parseProjects(readSettings(file('collab-projects.json')));
    assert.equal(remaining[0].mode,failure==='table'?'ro':'rw');
  }
});
