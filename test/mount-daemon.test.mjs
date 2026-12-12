import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createLocalExecBackend } from '../local-exec-bridge.mjs';
import { readCollabStateSnapshot } from '../collab/cage-auth-probe.mjs';
import {
  ensureMountDaemon,
  getMountDaemonStatus,
  stopMountDaemon,
  daemonLocalExecRequest,
  ensureDaemonLocalExec,
} from '../mount-client.mjs';

function saveEnv(keys) {
  const saved = {};
  for (const k of keys) saved[k] = process.env[k];
  return saved;
}

function restoreEnv(saved) {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
}

test('mount-daemon starts detached, enforces token auth, reports health, and stops cleanly', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cage-mount-daemon-'));
  const prevEnv = saveEnv([
    'CAGE_APP_DATA_DIR',
    'CAGE_WEBDAV_PORT',
    'CAGE_MOUNT_CTL_PORT',
    'CAGE_EXEC_PORT',
    'CAGE_EXEC_DISABLE_TUNNEL',
    'CAGE_MOUNT_DAEMON_NO_EXEC',
  ]);
  const ctlPort = 39826;
  const davPort = 39825;
  process.env.CAGE_APP_DATA_DIR = tmp;
  process.env.CAGE_WEBDAV_PORT = String(davPort);
  process.env.CAGE_MOUNT_CTL_PORT = String(ctlPort);
  process.env.CAGE_EXEC_PORT = '39829';
  process.env.CAGE_EXEC_DISABLE_TUNNEL = '1';
  delete process.env.CAGE_MOUNT_DAEMON_NO_EXEC;
  fs.writeFileSync(path.join(tmp, 'live-mounts.json'), '[]');
  fs.writeFileSync(path.join(tmp, 'app-config.json'), JSON.stringify({ connectionMode: 'vmware' }));

  t.after(async () => {
    await stopMountDaemon({ force: true }).catch(() => {});
    await new Promise((r) => setTimeout(r, 250));
    restoreEnv(prevEnv);
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  const before = await getMountDaemonStatus();
  assert.equal(before.running, false);

  const started = await ensureMountDaemon({ ensureMounted: false });
  assert.equal(started.ok, true);
  assert.equal(started.running, true);
  assert.ok(Number.isInteger(started.pid) && started.pid > 0);

  // Reject unauthenticated request on control API
  const unauth = await fetch(`http://127.0.0.1:${ctlPort}/health`);
  assert.equal(unauth.status, 401);

  const status = await getMountDaemonStatus();
  assert.equal(status.running, true);
  assert.equal(status.pid, started.pid);
  assert.equal(typeof status.localExecReady, 'boolean');
  assert.equal(status.localExecPort, 39829);

  const stopped = await stopMountDaemon({ force: true });
  assert.equal(stopped.ok, true);
  await new Promise((r) => setTimeout(r, 300));
  const after = await getMountDaemonStatus();
  assert.equal(after.running, false);
});

test('mount-daemon writes collab-state.json atomically on start and marks disconnected on stop', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cage-mount-collab-state-'));
  const prevEnv = saveEnv([
    'CAGE_APP_DATA_DIR',
    'CAGE_WEBDAV_PORT',
    'CAGE_MOUNT_CTL_PORT',
    'CAGE_EXEC_PORT',
    'CAGE_EXEC_DISABLE_TUNNEL',
    'CAGE_MOUNT_DAEMON_NO_EXEC',
  ]);
  const davPort = 39835;
  const ctlPort = 39836;
  const execPort = 39828;
  process.env.CAGE_APP_DATA_DIR = tmp;
  process.env.CAGE_WEBDAV_PORT = String(davPort);
  process.env.CAGE_MOUNT_CTL_PORT = String(ctlPort);
  process.env.CAGE_EXEC_PORT = String(execPort);
  process.env.CAGE_EXEC_DISABLE_TUNNEL = '1';
  delete process.env.CAGE_MOUNT_DAEMON_NO_EXEC;

  const collabStatePath = path.join(tmp, 'collab-state.json');
  fs.writeFileSync(path.join(tmp, 'live-mounts.json'), '[]');
  fs.writeFileSync(path.join(tmp, 'app-config.json'), JSON.stringify({ connectionMode: 'vmware' }));
  fs.writeFileSync(collabStatePath, JSON.stringify({
    cageUiRunning: true,
    cageUiUrl: 'http://127.0.0.1:18924',
    seat: 'idle',
  }, null, 2));

  t.after(async () => {
    await stopMountDaemon({ force: true }).catch(() => {});
    await new Promise((r) => setTimeout(r, 250));
    restoreEnv(prevEnv);
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  const started = await ensureMountDaemon({ ensureMounted: false });
  assert.equal(started.ok, true);
  assert.equal(started.running, true);
  assert.equal(started.localExecPort, execPort);

  const runningState = JSON.parse(fs.readFileSync(collabStatePath, 'utf8'));
  assert.equal(runningState.connected, true);
  assert.equal(runningState.mountActive, false);
  assert.equal(runningState.localExecReady, false);
  assert.equal(runningState.localExecPort, execPort);
  assert.equal(runningState.daemonPid, started.pid);
  assert.equal(typeof runningState.updatedAt, 'number');
  // Existing fields merged and preserved
  assert.equal(runningState.cageUiRunning, true);
  assert.equal(runningState.cageUiUrl, 'http://127.0.0.1:18924');
  assert.equal(runningState.seat, 'idle');

  const stopped = await stopMountDaemon({ force: true });
  assert.equal(stopped.ok, true);

  const stoppedState = JSON.parse(fs.readFileSync(collabStatePath, 'utf8'));
  assert.equal(stoppedState.connected, false);
  assert.equal(stoppedState.mountActive, false);
  assert.equal(stoppedState.localExecReady, false);
  assert.equal(stoppedState.daemonPid, null);
  assert.equal(typeof stoppedState.updatedAt, 'number');
  assert.equal(stoppedState.cageUiRunning, true);
  assert.equal(stoppedState.cageUiUrl, 'http://127.0.0.1:18924');
  assert.equal(stoppedState.seat, 'idle');

  await new Promise((r) => setTimeout(r, 300));
  const downRes = await daemonLocalExecRequest('/status', { timeoutMs: 2000 });
  assert.equal(downRes.ok, false);
  assert.equal(downRes.daemonDown, true);
  assert.equal(downRes.status, 0);
  assert.equal(downRes.data, null);
});

test('mount-client authenticated local-exec endpoints work through mount-daemon', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cage-mount-local-exec-'));
  const prevEnv = saveEnv([
    'CAGE_APP_DATA_DIR',
    'CAGE_WEBDAV_PORT',
    'CAGE_MOUNT_CTL_PORT',
    'CAGE_EXEC_PORT',
    'CAGE_EXEC_DISABLE_TUNNEL',
    'CAGE_MOUNT_DAEMON_NO_EXEC',
  ]);
  const davPort = 39845;
  const ctlPort = 39846;
  const execPort = 39828;
  process.env.CAGE_APP_DATA_DIR = tmp;
  process.env.CAGE_WEBDAV_PORT = String(davPort);
  process.env.CAGE_MOUNT_CTL_PORT = String(ctlPort);
  process.env.CAGE_EXEC_PORT = String(execPort);
  process.env.CAGE_EXEC_DISABLE_TUNNEL = '1';
  delete process.env.CAGE_MOUNT_DAEMON_NO_EXEC;

  fs.writeFileSync(path.join(tmp, 'live-mounts.json'), '[]');
  fs.writeFileSync(path.join(tmp, 'app-config.json'), JSON.stringify({ connectionMode: 'vmware' }));

  t.after(async () => {
    await stopMountDaemon({ force: true }).catch(() => {});
    await new Promise((r) => setTimeout(r, 250));
    restoreEnv(prevEnv);
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  const ensured = await ensureDaemonLocalExec({ ensureMounted: false });
  assert.equal(ensured.ok, true);
  assert.equal(ensured.status, 200);
  assert.equal(ensured.data.port, execPort);
  assert.equal(ensured.data.serverListening, true);
  assert.equal(ensured.data.enabled, true);

  // Reject unauthenticated request on /local-exec/*
  const unauth = await fetch(`http://127.0.0.1:${ctlPort}/local-exec/status`);
  assert.equal(unauth.status, 401);

  const st = await daemonLocalExecRequest('/status');
  assert.equal(st.ok, true);
  assert.equal(st.status, 200);
  assert.equal(st.data.port, execPort);
  assert.equal(st.data.serverListening, true);

  const jobs = await daemonLocalExecRequest('/jobs');
  assert.equal(jobs.ok, true);
  assert.equal(jobs.status, 200);
  assert.equal(jobs.data.ok, true);
  assert.ok(Array.isArray(jobs.data.jobs));

  const instanceId = ensured.data.instanceId;
  const backend = createLocalExecBackend({requiresDaemon: () => true, requestDaemon:daemonLocalExecRequest});
  await backend.start();
  const token = fs.readFileSync(path.join(tmp,'mount-daemon.token'),'utf8').trim();
  const post = async (route,body,id) => {
    const response = await fetch(`http://127.0.0.1:${ctlPort}${route}`,{
      method:'POST',redirect:'error',signal:AbortSignal.timeout(3000),body:JSON.stringify(body),
      headers:{'X-Cage-Token':token,...(id ? {'X-Cage-Instance':id} : {})},
    });
    return {status:response.status,data:await response.json()};
  };
  await t.test('backend and daemon agree on policy, instance, empty mount and VM compute state',async () => {
    assert.ok(instanceId);
    for (const route of ['/status','/jobs']) {
      const r = await backend.request(route,{instanceId});
      assert.equal(r.ok,true);
      assert.equal(r.data.connectionMatches,true);
      assert.equal(r.data.execPolicy,1);
      assert.equal(r.data.instanceId,instanceId);
      assert.deepEqual(r.data.jobs,[]);
    }
    const m = await ensureMountDaemon({instanceId});
    assert.equal(m.ok,true); assert.equal(m.mounted,false);
    assert.equal(readCollabStateSnapshot(tmp).readOnly.compute.state,'unavailable');
  });
  await t.test('authenticated requests without the right owner or typed options cannot mutate state',async () => {
    for (const id of [undefined,'different']) {
      assert.equal((await post('/local-exec/config',{enabled:false},id)).status,409);
      for (const route of ['/ensure','/unmount','/shutdown']) {
        assert.equal((await post(route,{instanceId:id,reuse:true,checkOnly:false})).status,409);
      }
    }
    assert.equal((await post('/ensure',{instanceId,reuse:'false'})).status,400);
    assert.equal((await post('/unmount',{instanceId,checkOnly:1})).status,400);
    assert.equal((await backend.request('/config',{instanceId:'different',method:'POST',body:{enabled:false}})).data.unknown,true);
    assert.equal((await backend.request('/status')).data.enabled,true);
  });
  await t.test('connection drift invalidates the old daemon and its snapshot, without applying writes',async () => {
    const file = path.join(tmp,'app-config.json');
    const original = fs.readFileSync(file);
    try {
      fs.writeFileSync(file,JSON.stringify({connectionMode:'vmware',sshPort:1}));
      assert.equal((await backend.request('/status')).data.unknown,true);
      const refused = await post('/local-exec/config',{enabled:false},instanceId);
      assert.equal(refused.status,409); assert.equal(refused.data.connectionMatches,false);
      const snapshot = readCollabStateSnapshot(tmp);
      assert.equal(snapshot.connected,false);
      assert.equal(snapshot.readOnly.compute.state,'unknown');
      assert.equal(snapshot.readOnly.mount.state,'unknown');
    } finally { fs.writeFileSync(file,original); }
    assert.equal((await backend.request('/status')).data.enabled,true);
  });
  await t.test('damaged maps do not imply an empty mount',async () => {
    const file = path.join(tmp,'live-mounts.json');
    try {
      fs.writeFileSync(file,'{');
      assert.equal((await ensureMountDaemon({instanceId})).ok,false);
      assert.equal((await post('/ensure',{instanceId,reuse:true})).data.ok,false);
    } finally { fs.writeFileSync(file,'[]'); }
  });
  const cfgRes = await backend.request('/config', {
    instanceId,method: 'POST',
    body: { enabled: false },
  });
  assert.equal(cfgRes.ok, true);
  assert.equal(cfgRes.status, 200);
  assert.equal(cfgRes.data.enabled, false);

  const stAfter = await daemonLocalExecRequest('/status');
  assert.equal(stAfter.ok, true);
  assert.equal(stAfter.data.enabled, false);

  const missingLogs = await daemonLocalExecRequest('/logs?id=no-such-job');
  assert.equal(missingLogs.ok, false);
  assert.equal(missingLogs.status, 404);
  assert.equal(missingLogs.daemonDown, undefined);

  const killAllRes = await daemonLocalExecRequest('/kill-all', { method: 'POST', body: {} });
  assert.equal(killAllRes.ok, true);
  assert.equal(killAllRes.status, 200);
  assert.equal(killAllRes.data.killed, 0);

  const stopped = await stopMountDaemon({ force: true });
  assert.equal(stopped.ok, true);
  const collabState = JSON.parse(fs.readFileSync(path.join(tmp, 'collab-state.json'), 'utf8'));
  assert.equal(collabState.connected, false);
  assert.equal(collabState.daemonPid, null);
});
