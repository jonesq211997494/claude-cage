import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {randomUUID} from 'node:crypto';
import {observation, projectReadOnly, seatObservation, authorizationObservation, mountObservation, computeObservation} from '../collab/read-only.mjs';
import {writeAccountStatusSnapshot, readAccountStatusSnapshot, updateAccountQuotaSnapshot, writeCollabStateSnapshot, readCollabStateSnapshot, invalidateConnectionSnapshots} from '../collab/cage-auth-probe.mjs';

const {now,cases} = JSON.parse(fs.readFileSync(new URL('./Cage.fixture.json',import.meta.url)));
const idle = {anyBusy:false,collabBusy:false,ptyClaudeBusy:false,desktopRunning:false,desktopStarting:false,strayClaudeRunning:false,localVmActive:false,holder:'none'};
function temporary(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),'cage-synthetic-'));
  t.after(() => fs.rmSync(dir,{recursive:true,force:true}));
  return dir;
}

test('five shared fixture cases: independent clocks, legacy and future schema', () => {
  const groups = cases.map(c => c.files['collab-state.json'].readOnly);
  assert.equal(groups.length,5);
  const output = groups.map(g => projectReadOnly(g,now));
  assert.deepEqual(output,[groups[0],groups[1],{schema:1,compute:groups[2].compute},null,null]);
  for (const k of ['account','seat','authorization','compute','mount']) {
    const valid = groups[0][k];
    assert.deepEqual(valid,observation(k,valid.state,valid,valid.checkedAt));
    for (const bad of [{checkedAt:null},{checkedAt:0},{checkedAt:now+1},{expiresAt:now},{expiresAt:valid.expiresAt+1},{expiresAt:'later'}]) {
      assert.deepEqual(projectReadOnly({schema:1,[k]:{...valid,...bad}},now),{schema:1});
    }
  }
});

test('unknown state, count and mode conflicts never prove availability', () => {
  for (const [k,state,extra] of [['compute','ready',{runningCount:1}],['compute','busy',{runningCount:0}],
    ['authorization','matched',{projectCount:0}],['authorization','none',{projectCount:'0'}],
    ['mount','mounted',{mode:'vmware'}],['seat','free'],['account','yes']]) {
    assert.equal(observation(k,state,extra).state,'unknown');
  }
});

test('snapshot projection discards arbitrary nested values and unsafe legacy fields', t => {
  const dir = temporary(t);
  const hidden = {note:'synthetic-secret',token:'synthetic-secret'};
  fs.writeFileSync(path.join(dir,'collab-state.json'),JSON.stringify({connected:true,history:{deep:hidden},usage:hidden}));
  const seat = observation('seat','idle');
  writeCollabStateSnapshot(dir,{seat:{...idle,holder:'synthetic-secret'},mountInstanceId:'synthetic-secret',
    cageUiUrl:'http://127.0.0.1:3000/synthetic-secret',readOnly:{schema:1,seat:{...seat,...hidden},...hidden},...hidden});
  const raw = fs.readFileSync(path.join(dir,'collab-state.json'),'utf8');
  assert.doesNotMatch(raw,/synthetic-secret/);
  assert.deepEqual(JSON.parse(raw).readOnly,{schema:1,seat});
  assert.equal(readCollabStateSnapshot(dir).seat.anyBusy,null);
  assert.deepEqual(fs.readdirSync(dir),['collab-state.json']);
});

test('stale observations cannot replace newer samples; UI heartbeat does not refresh other groups', t => {
  const dir = temporary(t);
  const at = Date.now()-3000;
  const account = observation('account','logged-out',{},at);
  const seat = observation('seat','busy',{},at);
  writeCollabStateSnapshot(dir,{readOnly:{schema:1,account,seat}});
  writeCollabStateSnapshot(dir,{readOnly:{schema:1,seat:observation('seat','idle',{},at-1)}});
  writeCollabStateSnapshot(dir,{cageUiRunning:true});
  assert.deepEqual(readCollabStateSnapshot(dir).readOnly,{schema:1,account,seat});
});

test('old account and nested seat times cannot be refreshed by writing the cache', t => {
  const dir = temporary(t);
  const checkedAt = Date.now()-60000;
  writeAccountStatusSnapshot(dir,{loggedIn:true,checkedAt,seat:idle});
  assert.deepEqual(readCollabStateSnapshot(dir).readOnly,{schema:1});
  writeAccountStatusSnapshot(dir,{loggedIn:false,seat:{...idle,checkedAt}});
  assert.equal(readCollabStateSnapshot(dir).readOnly.seat,undefined);
  writeAccountStatusSnapshot(dir,{loggedIn:true,checkedAt:Date.now()+60000,seat:idle});
  assert.equal(readCollabStateSnapshot(dir).readOnly.account.state,'unknown');
  assert.equal(readCollabStateSnapshot(dir).readOnly.seat.state,'unknown');
  fs.writeFileSync(path.join(dir,'account-status.json'),'{"loggedIn":true}');
  assert.equal(readAccountStatusSnapshot(dir).checkedAt,null);
});

test('invalid active membership cannot leave a reusable logged-in cache', t => {
  const dir = temporary(t);
  const member = {id:'a',loggedIn:true};
  for (const accounts of [[member,member],[{...member,id:'b'}],[{...member,active:false}],[],{},[{...member,loggedIn:'yes'}]]) {
    writeAccountStatusSnapshot(dir,{activeId:'a',accounts:[member]});
    assert.equal(writeAccountStatusSnapshot(dir,{activeId:'a',loggedIn:true,accounts}),null);
    assert.equal(readAccountStatusSnapshot(dir),null);
    assert.equal(readCollabStateSnapshot(dir).readOnly.account.state,'unknown');
  }
});

test('quota cannot imply login, cross accounts, or fabricate fetchedAt', t => {
  const dir = temporary(t);
  const quota = updateAccountQuotaSnapshot(dir,{activeId:'a',supported:'true'});
  assert.equal(quota.ok,false);
  assert.equal(quota.quota.fetchedAt,null);
  assert.equal(quota.quota.supported,false);
  writeAccountStatusSnapshot(dir,{activeId:'b',loggedIn:false});
  assert.equal(updateAccountQuotaSnapshot(dir,{activeId:'a',supported:true}),null);
  assert.equal(readAccountStatusSnapshot(dir).quota,undefined);
  assert.deepEqual(Object.keys(readCollabStateSnapshot(dir).readOnly.account).sort(),['checkedAt','expiresAt','state']);
});

test('seat requires complete idle evidence and handles contradictory occupancy', () => {
  assert.equal(seatObservation(idle).state,'idle');
  for (const patch of [{ok:0},{unknown:true},{holder:'other'},{desktopPids:{}},{localVmActive:null}]) assert.equal(seatObservation({...idle,...patch}).state,'unknown');
  for (const patch of [{collabBusy:true},{desktopPids:[1]},{strayClaudeRunning:true}]) assert.equal(seatObservation({...idle,...patch}).state,'busy');
});

test('authorization compares unique, complete mapped tables, never a project identifier', () => {
  const a = {path:'/home/dev/win-mount/sample',mode:'rw',localExec:true};
  const b = {...a,path:a.path+'/nested',mode:'ro',localExec:false};
  const same = authorizationObservation([a,b],[b,a]);
  assert.equal(same.state,'matched'); assert.equal(same.projectCount,2);
  assert.doesNotMatch(JSON.stringify(same),/sample|path|localExec/);
  assert.equal(authorizationObservation([],[]).state,'none');
  assert.equal(authorizationObservation([a],[]).state,'mismatch');
  for (const bad of [null,[a,a],[{...b,localExec:true}],[{...a,localExec:1}],[{...a,path:a.path+'/..'}]]) assert.equal(authorizationObservation([],bad).state,'unknown');
});

test('compute needs current bridge evidence and confirmed job counts', () => {
  const live = {ok:true,enabled:true,jobs:[],runningCount:0,vpsMode:true,ready:true,serverListening:true,tunnelProcAlive:true,tunnelUp:true,tokenSynced:true,
    remoteTools:{portUp:true,envOk:true,cliOk:true,mcpOk:true}};
  assert.equal(computeObservation(live).state,'ready');
  assert.equal(computeObservation({...live,enabled:false,ready:false}).state,'disabled');
  assert.equal(computeObservation({...live,ready:false,tunnelUp:false}).state,'unavailable');
  const running = {status:'running',busy:true};
  assert.equal(computeObservation({...live,jobs:[running],runningCount:1}).state,'busy');
  for (const patch of [{remoteTools:null},{closing:true},{policyError:'bad'},{runningCount:1},{jobs:[running]},
    {jobs:[{...running,stopState:'unconfirmed'}],runningCount:1},{jobs:[{status:'killed',busy:false,finishedAt:1,stopState:'pending'}]}]) {
    assert.equal(computeObservation({...live,...patch}).state,'unknown');
  }
});

test('passive polls preserve only fresh live proof, even with completed jobs, without renewing it', () => {
  const finished = {status:'completed',busy:false,finishedAt:Date.now()-6000,stopState:null};
  const poll = {ok:true,enabled:true,jobs:[finished],runningCount:0,vpsMode:true,ready:true,serverListening:true,
    tunnelProcAlive:true,tunnelUp:true,tokenSynced:true,remoteTools:null};
  const previous = observation('compute','ready',{runningCount:0},Date.now()-5000);
  const passive = {passive:true,previous};
  assert.deepEqual(computeObservation(poll,passive),previous);
  assert.equal(computeObservation(poll).state,'unknown');
  for (const prior of [null,{...previous,expiresAt:Date.now()},{...previous,checkedAt:Date.now()+5000},{...previous,runningCount:1}]) {
    assert.equal(computeObservation(poll,{passive:true,previous:prior}).state,'unknown');
  }
  for (const patch of [{jobs:null},{jobs:[{...finished,finishedAt:'1'}]},{jobs:[{...finished,finishedAt:Date.now()+60000}]},
    {jobs:[{...finished,stopState:'unconfirmed'}]},{unknown:true},{resultUnknown:true},{tokenSynced:false},{ready:false},{tunnelUp:false},
    {remoteTools:{portUp:true,envOk:true,cliOk:true,mcpOk:true}}]) {
    assert.equal(computeObservation({...poll,...patch},passive).state,'unknown');
  }
  assert.equal(computeObservation({...poll,enabled:false,ready:false},passive).state,'disabled');
  assert.equal(computeObservation({...poll,jobs:[{status:'running',busy:true}],runningCount:1},passive).state,'busy');
});

test('mount requires same connection, actual remote mount and fresh observation', () => {
  const health = {connectionMatches:true,state:'mounted',mounted:true,remoteMounted:true,tunnelUp:true,checkedAt:now-2000,busy:false,unknown:false};
  assert.equal(mountObservation(health,'vps',now).state,'mounted');
  for (const patch of [{remoteMounted:null},{checkedAt:now-75000},{checkedAt:now+1},{connectionMatches:false},{busy:true},{unknown:true},{tunnelUp:false}]) {
    assert.equal(mountObservation({...health,...patch},'vps',now).state,'unknown');
  }
});

test('old daemon and lock contention cannot overwrite owner; retarget clears evidence', t => {
  const dir = temporary(t);
  writeAccountStatusSnapshot(dir,{loggedIn:true});
  const current = writeCollabStateSnapshot(dir,{mountInstanceId:randomUUID(),connected:true});
  assert.equal(writeCollabStateSnapshot(dir,{connected:false},{owner:randomUUID()}),null);
  const lock = path.join(dir,'collab-state.json.lock');
  fs.writeFileSync(lock,'other');
  assert.equal(writeCollabStateSnapshot(dir,{connected:false}),null);
  assert.equal(fs.readFileSync(lock,'utf8'),'other');
  assert.deepEqual(readCollabStateSnapshot(dir),current);
  fs.unlinkSync(lock);
  invalidateConnectionSnapshots(dir);
  assert.equal(readAccountStatusSnapshot(dir),null);
  assert.equal(readCollabStateSnapshot(dir).readOnly,undefined);
});
