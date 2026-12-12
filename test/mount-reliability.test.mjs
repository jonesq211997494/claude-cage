import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { EventEmitter } from 'node:events';
import path from 'node:path';
import { policyCompatible } from '../connection-policy.mjs';
import { hasActiveJobs } from '../exit-guard.mjs';

// Do not import the daemon: it binds ports on startup. Only evaluate the logic
// between explicit markers, with no real filesystem, process or transport.
function section(file, from, to) {
  const source = readFileSync(new URL('../' + file, import.meta.url), 'utf8');
  const start = source.indexOf(from), end = source.indexOf(to, start + 1);
  assert.ok(start >= 0 && end > start, 'missing simulation boundaries');
  return source.slice(start, end);
}
const clientCode = section('mount-client.mjs', 'function getDataDir()', 'export async function daemonLocalExecRequest').replaceAll('export ', '');
const missed = code => Object.assign(new Error('simulated'), { code });
const health = { checkedAt:Date.now(), busy:false, unknown:false, execPolicy:1, connectionMatches:true, ok: true, running: true, state: 'standby', pid: 123, instanceId: 'one',
  tunnelUp: false, mounted: false, remoteMounted: false, expiresAt: Date.now() + 60000 };
function client(reply, { token = true, alive = false } = {}) {
  const requests = [];
  const ctx = {
    policyCompatible, requests, starts: 0, DAEMON_SCRIPT: 'mock', path,
    fs: {
      readFileSync(name) {
        if (name.endsWith('.token') && token) return 'a'.repeat(48);
        throw missed('ENOENT');
      }, mkdirSync() {}, writeFileSync() {}, unlinkSync() {},
    },
    process: { pid: 42, env: { CAGE_APP_DATA_DIR: 'mock' }, kill(pid, signal) {
      assert.equal(signal, 0); assert.equal(pid, health.pid);
      if (!alive) throw missed('ESRCH');
    } },
    spawn() { ctx.starts++; token = true; return { once() {}, unref() {} }; },
    setTimeout: fn => fn(), AbortSignal: { timeout() {} },
    async fetch(url, options) {
      const endpoint = new URL(url).pathname;
      requests.push({ endpoint, body: options.body && JSON.parse(options.body) });
      const data = await reply(endpoint, requests.length);
      return { ok: true, status: 200, json: async () => data };
    },
  };
  vm.runInNewContext(clientCode, ctx);
  return ctx;
}

test('missing credentials, malformed health and timeouts never acknowledge stop/unmount or start a second daemon', async () => {
  for (const c of [client(() => health, { token: false }), client(() => ({})), client(() => { throw missed('ETIMEDOUT'); })]) {
    for (const op of [c.stopMountDaemon, c.unmountViaDaemon, c.ensureMountDaemon]) {
      const r = await op();
      assert.equal(r.ok, false); assert.equal(r.unknown, true);
    }
    assert.equal(c.starts, 0);
    assert.ok(c.requests.every(r => r.endpoint === '/health'));
  }
});

test('first boot only after refusal; concurrent callers share the launch', async () => {
  const c = client((_, n) => { if (n < 3) throw missed('ECONNREFUSED'); return health; }, { token: false });
  const results = await Promise.all([1, 2, 3].map(() => c.ensureMountDaemon({ ensureMounted: false })));
  assert.equal(c.starts, 1); assert.ok(results.every(r => r.ok && r.running && !r.mounted));
});

test('legacy intent is not readiness; only live confirmation can be reused; destructive calls refused', async () => {
  const c = client(() => ({ ok: true, pid: 88, running: true, tunnelUp: true, mounted: true, keepMounted: true }));
  assert.equal((await c.getMountDaemonStatus()).mounted, false);
  assert.equal((await c.getMountDaemonStatus({ live: true })).mounted, true);
  assert.equal((await c.stopMountDaemon({ force: true })).ok, false);
  assert.equal(c.starts, 0); assert.ok(c.requests.every(r => r.endpoint === '/health'));
});

test('stale, mismatched and busy instances never receive a mutation', async () => {
  for (const patch of [{ instanceId: 'two' }, { expiresAt: 1 }, { busy: true }, { busy: undefined }, { unknown: undefined }, { execPolicy: undefined }, { connectionMatches: false }]) {
    const c = client(() => ({ ...health, ...patch }));
    for (const op of [c.stopMountDaemon, c.unmountViaDaemon, c.ensureMountDaemon]) {
      assert.equal((await op({ instanceId: 'one' })).ok, false);
    }
    assert.ok(c.requests.every(r => r.endpoint === '/health'));
  }
});

test('lost mutation receipt triggers read-only recheck, no replay or false success', async () => {
  for (const action of ['stopMountDaemon', 'unmountViaDaemon']) {
    const c = client(endpoint => { if (endpoint !== '/health') throw missed('ETIMEDOUT'); return health; });
    const r = await c[action]();
    assert.equal(r.unknown, true); assert.equal(r.ok, false);
    assert.equal(c.requests.length, 3); assert.equal(c.requests[1].body.instanceId, 'one');
    assert.equal(c.requests[2].endpoint, '/health');
  }
});

test('shutdown requires both connection refusal and original PID disappearance; a replacement is not success', async () => {
  for (const scenario of ['exit', 'alive', 'replaced', 'timeout']) {
    const c = client((_, n) => {
      if (n === 1) return health;
      if (n === 2) return { ...health, stopping: true };
      if (scenario === 'replaced') return { ...health, instanceId: 'two' };
      throw missed(scenario === 'timeout' ? 'ETIMEDOUT' : 'ECONNREFUSED');
    }, { alive: scenario === 'alive' });
    const r = await c.stopMountDaemon();
    assert.equal(r.ok, scenario === 'exit'); assert.equal(r.stopped, scenario === 'exit');
  }
});

test('incomplete positive receipts cannot confirm remote mount or removal', async () => {
  const c = client(endpoint => endpoint === '/health' ? health : { ok: true, instanceId: 'one', mounted: endpoint === '/ensure' });
  assert.equal((await c.ensureMountDaemon()).unknown, true);
  assert.equal((await c.unmountViaDaemon()).unknown, true);
});

test('empty map standby without a probe is not permission to remove a mapping', async () => {
  const standby = {...health, mounts:[], checkedAt:null, remoteMounted:null, expiresAt:Date.now()+14000};
  const c = client(endpoint => endpoint === '/health' ? health : {...standby,checked:true,unmounted:true});
  assert.equal((await c.ensureMountDaemon()).ok,true);
  assert.equal((await c.unmountViaDaemon({checkOnly:true})).unknown,true);
  assert.equal((await c.unmountViaDaemon()).unknown,true);
  for (const patch of [{expiresAt:Date.now()+60000},{expiresAt:String(standby.expiresAt)},
    {remoteMounted:true},{checkedAt:Date.now()},{tunnelUp:true},{unknown:true}]) {
    const bad = client(endpoint => endpoint === '/health' ? health : {...standby,...patch});
    assert.equal((await bad.ensureMountDaemon()).unknown,true);
  }
});

test('partial removal requires a fresh, coherent mounted or unmounted observation plus the check receipt', async () => {
  const mounted = {...health,state:'mounted',mounted:true,remoteMounted:true,tunnelUp:true};
  for (const state of [mounted,health]) {
    for (const patch of [{},{checked:false},{unknown:true},{busy:true},{checkedAt:null},{checkedAt:Date.now()+60000},
      {expiresAt:Date.now()+90000},{remoteMounted:!state.remoteMounted},{tunnelUp:!state.tunnelUp},{state:'tunnel'}]) {
      const c = client(endpoint => endpoint === '/health' ? health : {...state,checked:true,...patch});
      const result = await c.unmountViaDaemon({checkOnly:true});
      assert.equal(result.ok,Object.keys(patch).length===0);
      assert.equal(c.requests.filter(r=>r.endpoint==='/unmount').length,1);
    }
  }
});

test('active transfers and unconfirmed executor cleanup veto shutdown',async()=>{
  const d = daemon();
  vm.runInContext('davTransfers=1;',d);
  assert.equal((await d.shutdown()).status,409);
  assert.equal(d.commands.length,0);
  vm.runInContext('davTransfers=0;',d);
  d.cleanupLocalExecOnce = async()=>({ok:false});
  assert.equal((await d.shutdown()).ok,false);
  assert.equal(vm.runInContext('shuttingDown',d),false);
});
const daemonCode = section('mount-daemon.mjs', 'function shellQuote(s)', 'function sshRun(') +
  section('mount-daemon.mjs', 'let tunnelProc = null;', 'const localExecBridge =') +
  section('mount-daemon.mjs', 'function isTunnelProcAlive()', 'const webdavSrv =');
function daemon({ seat = '{"anyBusy":false,"collabBusy":false,"ptyClaudeBusy":false,"desktopRunning":false,"desktopStarting":false,"strayClaudeRunning":false,"localVmActive":false}', jobs = [], verify = 'UNMOUNTED', ok = true } = {}) {
  const commands = [];
  const ctx = { commands, hasActiveJobs, connection:{matches:()=>true}, VERSION: 'test', INSTANCE_ID: 'one', TTL_MS: 75000, MOUNT_SCRIPT: 'mock',
    process: { pid: 123 }, localExecBridge: { listJobs: () => jobs },
    loadAppConfig: () => ({ connectionMode: 'vps' }), publishCollabState() {},
    publishCollabDisconnected() {}, async cleanupLocalExecOnce() { return {ok:true}; }, setTimeout() {},
    async sshRun(_, cmd) {
      commands.push(cmd);
      if (cmd.endsWith('seat status')) return { ok: true, stdout: seat };
      if (cmd.endsWith(' unmount')) return { ok, stdout: 'UNMOUNTED' };
      return { ok: true, stdout: verify };
    },
  };
  vm.createContext(ctx); vm.runInContext(daemonCode, ctx);
  return ctx;
}

test('seat uncertainty, busy seat and active execution block shutdown before unmount', async () => {
  for (const opts of [{ seat: '{"anyBusy":false}' }, { seat: '{}' }, { seat: 'invalid' }, { seat: '{"anyBusy":false,"desktopStarting":true}' }, { jobs: [{ status: 'running' }] }]) {
    const d = daemon(opts);
    assert.equal((await d.shutdown()).ok, false);
    assert.ok(!d.commands.some(cmd => cmd.endsWith(' unmount')));
  }
});

test('shutdown checks command and mountinfo; overlapping operations cannot race', async () => {
  for (const opts of [{ verify: 'MOUNTED' }, { verify: '' }, { ok: false }, {}]) {
    const d = daemon(opts);
    const first = d.shutdown();
    assert.equal((await d.shutdown()).status, 409);
    const r = await first;
    assert.equal(r.ok, !Object.keys(opts).length);
    assert.notEqual(r.stopped, true);
    const cmd = d.commands.find(cmd => cmd.endsWith(' unmount'));
    assert.match(cmd, /^flock -n -o \/run\/claude-cage\/transition\.lock /);
    assert.ok(cmd.includes('seat status') && cmd.includes('[ "$seat" = "$1" ]'));
    assert.ok(d.commands.at(-1).includes('/proc/self/mountinfo'));
  }
});

test('unmount requires an explicit, current, idle receipt including tunnel exit', async () => {
  const receipt = { ...health, unmounted: true, unknown: false, busy: false };
  for (const patch of [{ expiresAt: 1 }, { tunnelUp: undefined }, { tunnelUp: true }, { busy: true }, { unknown: true }, {}]) {
    const c = client(endpoint => endpoint === '/health' ? health : { ...receipt, ...patch });
    const r = await c.unmountViaDaemon();
    assert.equal(r.ok, Object.keys(patch).length === 0);
  }
});

test('tunnel signal delivery is not exit; timeout keeps the child and blocks shutdown', async () => {
  for (const exits of [false, true]) {
    const d = daemon();
    const child = new EventEmitter();
    child.exitCode = null;
    child.kill = () => {
      child.killed = true;
      if (exits) child.emit('exit', 0);
      return true;
    };
    d.child = child;
    d.setTimeout = callback => { if (!exits) queueMicrotask(callback); };
    d.clearTimeout = () => {};
    vm.runInContext('tunnelProc = child; keepMounted = true;', d);
    const r = await d.shutdown();
    assert.equal(r.ok, exits);
    assert.equal(vm.runInContext('tunnelProc === null', d), exits);
    assert.equal(child.listenerCount('exit'), 0);
    if (!exits) assert.equal(d.mountHealth().state, 'unknown');
  }
});

test('tunnel and keepMounted are insufficient; unknown and expired probes drop readiness', () => {
  const d = daemon();
  assert.equal(d.mountHealth().state, 'standby');
  vm.runInContext('tunnelProc = {exitCode:null};', d);
  assert.equal(d.mountHealth().state, 'tunnel');
  vm.runInContext('keepMounted = true;', d);
  assert.equal(d.mountHealth().mounted, false);
  d.recordProbe(true); assert.equal(d.mountHealth().mounted, true);
  vm.runInContext('checkedAt -= TTL_MS;', d);
  assert.equal(d.mountHealth().state, 'unknown');
  d.recordProbe(null); assert.equal(d.mountHealth().mounted, false);
});
