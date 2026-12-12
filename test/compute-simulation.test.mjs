import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { EventEmitter } from "node:events";
import { PassThrough, Readable } from "node:stream";
import { createLocalExecServer, resolveExecCwd } from "../win-local-exec.mjs";
import { createLocalExecBackend, createLocalExecBridge, getProjectExecPolicy, setProjectExecDenied, affectedComputeJobs, planProjectExec } from "../local-exec-bridge.mjs";

// Synthetic workspaces only; never listen, spawn a command, probe a GPU or signal a PID.
function fixture(t) {
  const dir = fs.mkdtempSync(path.join(fileURLToPath(new URL(".", import.meta.url)), "lex-sim-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const root = path.join(dir, "p"), sub = path.join(root, "sub");
  fs.mkdirSync(sub, { recursive: true });
  fs.mkdirSync(sub + "2");
  const mounts = [{ name: "p", localPath: root, readOnly: false }, { name: "alias", localPath: sub, readOnly: false }];
  const children = [], signals = [], events = [];
  const cfg = { enabled: true };
  const srv = createLocalExecServer({ getMounts: () => mounts, getConfig: () => cfg,
    getProjectPolicy: () => getProjectExecPolicy(dir), confirmMs: 15,
    spawnJob() {
      const child = Object.assign(new EventEmitter(), { pid: 1000 + children.length, stdout: new PassThrough(), stderr: new PassThrough() });
      children.push(child);
      return child;
    },
    stopTree(pid) { signals.push(pid); return true; },
    onJobEvent: (event) => events.push(event)
  });
  function request(url, data, auth = true) {
    const req = Object.assign(Readable.from(data ? [JSON.stringify(data)] : []), {
      method: data ? "POST" : "GET", url, headers: auth ? { "x-cage-exec-token": srv.token } : {}
    });
    return new Promise((resolve) => {
      let status;
      srv.server.emit("request", req, { writeHead(n) { status = n; }, end(buf) { resolve({ status, ...JSON.parse(buf) }); } });
    });
  }
  return { root, sub, dir, mounts, cfg, children, signals, events, srv, request };
}

test("inheritance never confers compute from a mount or clears a denial", (t) => {
  const { dir, sub, root } = fixture(t);
  const existing = { path: sub, mode: "rw", localExec: true };
  const plan = (localExec, item = existing) => planProjectExec(getProjectExecPolicy(dir), sub, item, { mode: "rw", localExec, autoMount: true });
  assert.deepEqual(plan(undefined), { localExec: true, grant: false, blockBeforeSync: false });
  assert.equal(plan(undefined, null).localExec, false);
  assert.equal(plan("true").localExec, false);
  assert.equal(plan(false).blockBeforeSync, true);
  setProjectExecDenied(dir, sub, true);
  assert.equal(plan(undefined).localExec, false);
  assert.deepEqual(plan(true), { localExec: true, grant: true, blockBeforeSync: true });
  assert.deepEqual(getProjectExecPolicy(dir).blocked, [sub]);
  setProjectExecDenied(dir, root, true);
  assert.equal(plan(true).grant, false);
  assert.equal(plan(undefined).localExec, false);
});

test("malformed config fails closed; a failed save cannot grant access or claim persistence", async (t) => {
  const { dir } = fixture(t);
  const file = path.join(dir, "local-exec-config.json");
  const bridge = () => createLocalExecBridge({ appDataDir: dir, disableTunnel: true, getConnMode: () => "vmware" });
  const original = bridge();
  assert.equal((await original.getStatus()).enabled, true);
  assert.equal((await original.setConfig({ enabled: "false" })).ok, false);
  assert.equal((await original.setConfig({ enabled: false })).ok, true);
  assert.equal((await bridge().getStatus()).enabled, false);
  for (const raw of ["{", "[]", '{"enabled":"false"}', '{"enabled":true,"allowReadOnlyExec":"false"}']) {
    fs.writeFileSync(file, raw);
    const st = await bridge().getStatus();
    assert.equal(st.enabled, false);
    assert.equal(st.allowReadOnlyExec, false);
    assert.ok(st.configError);
  }
  fs.unlinkSync(file);
  const active = bridge();
  fs.mkdirSync(file); // force atomic rename failure, even as an administrator
  const off = await active.setConfig({ enabled: false });
  assert.equal(off.ok, false);
  assert.equal(off.enabled, false);
  assert.ok(off.configError);
  const on = await active.setConfig({ enabled: true, allowReadOnlyExec: true });
  assert.equal(on.ok, false);
  assert.equal(on.enabled, false);
  assert.equal(on.allowReadOnlyExec, false);
});

test("VPS lost replies and invalid responses never wake a fallback or replay a write", async () => {
  let starts = 0;
  const calls = [];
  let reply;
  const backend = createLocalExecBackend({
    requiresDaemon: () => true,
    inProcess: { async start() { starts++; } },
    async requestDaemon(route, opts) {
      calls.push([route, opts]);
      if (reply instanceof Error) throw reply;
      return reply;
    }
  });
  await backend.start();
  assert.equal(calls.length, 0);
  for (const route of ["/status", "/jobs", "/config", "/reconnect", "/test", "/kill", "/kill-all"]) {
    const opts = { method: ["/status", "/jobs"].includes(route) ? "GET" : "POST" };
    for (reply of [new Error("lost"), { daemonDown: true }, null, { ok: true, status: 200, data: {} },
      { ok: true, status: 200, data: { ok: true } }, { ok: false, status: 404, data: { ok: false, error: "Not Found" } }]) {
      const r = await backend.request(route, opts);
      assert.deepEqual(calls.splice(0), [[route, opts]]);
      assert.equal(r.status, 503);
      assert.equal(r.data.unknown, true);
      assert.equal(r.data.ok, false);
      assert.equal(r.data.jobs, undefined);
    }
  }
  reply = { ok: false, status: 409, data: { ok: false, remaining: ["a"] } };
  assert.equal(await backend.request("/kill-all", { method: "POST" }), reply);
  reply = { ok: true, status: 200, data: { ok: true, execPolicy: 1, instanceId:"one", connectionMatches:true, jobs: [], enabled: true, runningCount: 0 } };
  assert.equal(await backend.request("/status"), reply);
  assert.equal(starts, 0);
});

test("daemon replies require matching job identity and confirmed terminal state", async (t) => {
  const { root } = fixture(t);
  const job = { id: "a", localCwd: root, status: "killed", finishedAt: 123, busy: false, stopState: "confirmed" };
  let reply;
  let calls = 0;
  const backend = createLocalExecBackend({ requiresDaemon: () => true, async requestDaemon() {
    calls++;
    return { ok: true, status: 200, data: { ok: true, execPolicy: 1, instanceId:"one", connectionMatches:true, ...reply } };
  } });
  await backend.start();
  const cases = [
    ["/kill", { job: { ...job, busy: undefined } }], ["/kill", { job: { ...job, stopState: undefined } }],
    ["/jobs", { instanceId: undefined, jobs: [] }], ["/jobs", { connectionMatches: false, jobs: [] }],
    ["/jobs", { execPolicy: undefined, jobs: [] }], ["/kill", { execPolicy: undefined, job }],
    ["/kill", { job: { ...job, busy: true } }], ["/kill", { job: { ...job, status: "unknown" } }],
    ["/kill", { job: { ...job, finishedAt: Date.now() + 60000 } }], ["/kill", { job: { ...job, finishedAt: 123.5 } }],
    ["/jobs", { jobs: [{ ...job, status: "running", busy: true, finishedAt: null, stopState: "confirmed" }] }],
    ["/kill", { job: { ...job, stopState: "unconfirmed" } }], ["/kill", { job: { ...job, id: "b" } }],
    ["/jobs", { jobs: [{ ...job, status: "running" }] }], ["/logs?id=b", { job: { ...job, stdout: "", stderr: "" } }],
    ["/env?refresh=1", {}], ["/config", { jobs: [], enabled: true, runningCount: 0 }],
    ["/kill-all", { remaining: [], runningCount: 0, killed: -1 }]
  ];
  for (const [route, data] of cases) {
    reply = data;
    assert.equal((await backend.request(route, { body: { id: "a", enabled: false } })).data.unknown, true);
  }
  reply = { job };
  assert.equal((await backend.request("/kill", { body: { id: "a" } })).ok, true);
  assert.equal(calls, cases.length + 1);
});

test("executor ownership remains pinned across mode changes and missing daemon APIs", async () => {
  let vps = true, starts = 0;
  const options = { requiresDaemon: () => vps, inProcess: { async start() { starts++; } } };
  const remote = createLocalExecBackend(options);
  await remote.start();
  assert.equal((await remote.request("/kill-all", { method: "POST" })).status, 503);
  vps = false;
  assert.equal((await remote.request("/status")).data.unknown, true);
  assert.equal(starts, 0);
  const standalone = createLocalExecBackend(options);
  await Promise.all([standalone.start(), standalone.start()]);
  assert.equal(await standalone.request("/status"), null);
  vps = true;
  assert.equal((await standalone.request("/test")).data.unknown, true);
  assert.equal(starts, 1);
});

test("shutdown and bulk endpoint retain unconfirmed tasks without allowing new work", async (t) => {
  const { request, srv, children } = fixture(t);
  const { job } = await request("/jobs/start", cmd);
  assert.equal((await request("/kill-all", {})).status, 409);
  const result = await srv.close();
  assert.equal(result.ok, false);
  assert.deepEqual(result.remaining, [job.id]);
  assert.equal((await request("/health")).runningCount, 1);
  assert.equal((await request("/jobs/start", cmd)).status, 403);
  children[0].emit("close", null);
  assert.equal((await srv.close()).ok, true);
});

test("VPS unknown state never starts a second executor or replays a request", async () => {
  let localStarts = 0;
  for (const response of [undefined, { daemonDown: true }, { status: 200, ok: true, data: {} },
    { status: 200, ok: true, data: { ok: true } }, { status: 404, ok: false, data: { ok: false, error: "Not Found" } },
    new Error("reply lost")]) {
    const calls = [];
    const backend = createLocalExecBackend({ requiresDaemon: () => true,
      inProcess: { async start() { localStarts++; } },
      async requestDaemon(route) {
        calls.push(route);
        if (response instanceof Error) throw response;
        return response;
      } });
    await backend.start();
    assert.deepEqual(calls, []);
    const routes = ["/status?live=1", "/jobs", "/config", "/reconnect", "/test", "/kill", "/kill-all"];
    for (const route of routes) {
      const r = await backend.request(route, { method: routes.indexOf(route) < 2 ? "GET" : "POST" });
      assert.equal(r.status, 503);
      assert.equal(r.data.unknown, true);
      assert.equal(r.data.jobs, undefined);
    }
    assert.deepEqual(calls, routes);
  }
  assert.equal(localStarts, 0);
});

test("explicit local mode starts once; mode changes cannot redirect writes", async () => {
  let requiresDaemon = false, starts = 0, calls = 0;
  const backend = createLocalExecBackend({ requiresDaemon: () => requiresDaemon,
    inProcess: { async start() { starts++; } }, async requestDaemon() { calls++; } });
  await Promise.all([backend.start(), backend.start()]);
  assert.equal(await backend.request("/jobs"), null);
  requiresDaemon = true;
  assert.equal((await backend.request("/config", { method: "POST" })).data.unknown, true);
  assert.equal(starts, 1);
  assert.equal(calls, 0);
});

test("cleanup and bulk HTTP termination cannot retire a busy job without close", async (t) => {
  const { srv, children, request } = fixture(t);
  const { job } = await request("/jobs/start", cmd);
  const stop = await request("/kill-all", {});
  assert.equal(stop.status, 409);
  assert.deepEqual(stop.remaining, [job.id]);
  assert.equal((await srv.close()).ok, false);
  assert.equal((await request("/jobs/start", cmd)).status, 403);
  assert.equal(srv.listJobs()[0].busy, true);
  children[0].emit("close", 0);
  assert.equal((await srv.close()).ok, true);
});

const cmd = { command: "simulation" };
const subCmd = { ...cmd, cwd: "/home/dev/win-mount/p/sub" };

test("standalone mounts work; explicit denials survive list removal, restart, alias and RO override", async (t) => {
  const { dir, root, sub, mounts, srv, request, cfg, children } = fixture(t);
  const acl = path.join(dir, "collab-projects.json");
  assert.equal((await request("/jobs/start", cmd, false)).status, 401);
  cfg.enabled = false;
  assert.equal((await request("/jobs/start", cmd)).status, 403);
  cfg.enabled = true;
  const job = (await request("/jobs/start", subCmd)).job;
  assert.equal(job.status, "running");
  cfg.allowReadOnlyExec = true;
  for (const entry of [sub, { path: sub, mode: "ro", localExec: true }, { path: sub, mode: "rw", localExec: false }]) {
    fs.writeFileSync(acl, JSON.stringify([entry]));
    assert.equal((await request("/exec", subCmd)).status, 403);
    assert.equal((await request("/jobs/start", { ...cmd, cwd: "/home/dev/win-mount/alias" })).status, 403);
    assert.equal((await srv.runSyncDirect(subCmd)).ok, false);
  }
  setProjectExecDenied(dir, sub, true);
  fs.writeFileSync(acl, "[]");
  const policy = getProjectExecPolicy(dir);
  assert.equal(resolveExecCwd(subCmd.cwd, mounts, { policy }).ok, false);
  assert.equal(resolveExecCwd(subCmd.cwd + "2", mounts, { policy }).ok, true);
  assert.equal(resolveExecCwd("", mounts, { policy }).ok, true);
  assert.deepEqual(affectedComputeJobs(sub, srv.listJobs()).map((j) => j.id), [job.id]);
  assert.equal(affectedComputeJobs(sub + "2", srv.listJobs()).length, 0);
  const bridge = createLocalExecBridge({ appDataDir: dir, getMounts: () => mounts, disableTunnel: true });
  const status = await bridge.getStatus();
  assert.equal(status.env, null);
  assert.deepEqual(status.authorizedDirs.map((d) => d.name), ["p"]);
  setProjectExecDenied(dir, root, true);
  setProjectExecDenied(dir, sub, false);
  assert.equal((await request("/jobs/start", cmd)).status, 403);
  assert.equal((await request("/jobs/start", subCmd)).status, 403);
  setProjectExecDenied(dir, root, false);
  fs.writeFileSync(acl, JSON.stringify([{ path: sub, mode: "rw", localExec: true }]));
  assert.equal(resolveExecCwd(subCmd.cwd, mounts, { policy: getProjectExecPolicy(dir) }).ok, true);
  fs.writeFileSync(acl, "{");
  assert.equal((await request("/jobs/start", cmd)).status, 403);
  assert.equal(children.length, 1);
  children[0].emit("close", 0);
});

test("signal acknowledgement is not exit; single, bulk and sync callers share confirmation", async (t) => {
  const { srv, children, signals, events, request } = fixture(t);
  const sync = srv.runSyncDirect(cmd);
  const id = srv.listJobs()[0].id;
  const kill = srv.killJob(id);
  const all = srv.killAllRunning();
  assert.equal(srv.listJobs()[0].stopState, "pending");
  assert.equal((await request("/health")).runningCount, 1);
  assert.equal((await kill).ok, false);
  assert.equal((await sync).ok, false);
  const result = await all;
  assert.equal(result.ok, false);
  assert.deepEqual(result.remaining, [id]);
  assert.equal(result.killed, 0);
  assert.equal(signals.length, 1);
  const j = srv.listJobs()[0];
  assert.equal(j.status, "running");
  assert.equal(j.stopState, "unconfirmed");
  assert.equal(j.finishedAt, null);
  assert.equal(j.exitCode, null);
  const retry = srv.killJob(id);
  children[0].emit("close", 0);
  assert.equal((await retry).job.status, "killed");
  assert.equal((await request("/health")).runningCount, 0);
  assert.equal((await srv.killJob(id)).alreadyStopped, true);
  assert.deepEqual(events, ["start", "finish"]);
});

test("timeout remains busy and visible past history limit until late close", async (t) => {
  const { srv, children, request } = fixture(t);
  const sync = srv.runSyncDirect({ ...cmd, timeoutSec: 2 });
  const id = srv.listJobs()[0].id;
  const r = await sync;
  assert.equal(r.ok, false);
  assert.equal(r.stopReason, "timeout");
  assert.equal(r.status, "running");
  for (let i = 0; i < 55; i++) {
    const next = srv.runSyncDirect(cmd);
    children.at(-1).emit("close", 0);
    await next;
  }
  assert.equal((await request("/health")).runningCount, 1);
  assert.equal(srv.listJobs().length, 50);
  assert.equal(srv.getJobLogs(id).job.busy, true);
  children[0].emit("close", null);
  assert.equal(srv.getJobLogs(id).job.status, "timeout");
  assert.equal(srv.getJobLogs(id).job.exitCode, 124);
});

test("mixed bulk stop reports only confirmed exits; detached stdio does not cause a repeated PID kill", async (t) => {
  const { srv, children, signals, request } = fixture(t);
  const a = (await request("/jobs/start", cmd)).job;
  const b = (await request("/jobs/start", subCmd)).job;
  children[0].stdout.write("x".repeat(1200));
  assert.equal(srv.getJobLogs(a.id, 1000).job.truncated, true);
  children[1].emit("exit", 0);
  const stop = srv.killAllRunning();
  children[0].emit("close", null);
  const r = await stop;
  assert.equal(r.killed, 1);
  assert.deepEqual(r.remaining, [b.id]);
  assert.deepEqual(signals, [a.pid]);
  children[1].emit("close", 0);
  assert.equal(srv.getJobLogs(b.id).job.status, 'completed');
  assert.equal(srv.getJobLogs(b.id).job.stopState, null);
  assert.equal((await srv.killAllRunning()).runningCount, 0);
});

test("bounded UTF-8 logs preserve code points including at the requested tail", async (t) => {
  const { srv, children, request } = fixture(t);
  const { job } = await request("/jobs/start", cmd);
  children[0].stdout.write("算力".repeat(50000) + "\u{1f600}" + "x".repeat(999));
  const full = srv.getJobLogs(job.id, 262144).job;
  assert.equal(full.truncated, true);
  assert.ok(full.stdoutBytes <= 262144 && full.stdoutBytes === Buffer.byteLength(full.stdout));
  assert.ok(!full.stdout.includes("�"));
  assert.equal(srv.getJobLogs(job.id, 1000).job.stdout, "x".repeat(999));
  children[0].emit("close", 0);
});

test("HTTP stop conflicts and shutdown keep unconfirmed jobs visible and block new starts", async (t) => {
  const { srv, children, request } = fixture(t);
  const { job } = await request("/jobs/start", cmd);
  assert.equal((await request("/jobs/missing/kill", {})).status, 404);
  const single = await request(`/jobs/${job.id}/kill`, {});
  assert.equal(single.status, 409);
  assert.equal(single.job.busy, true);
  const all = await request("/kill-all", {});
  assert.equal(all.status, 409);
  assert.equal(all.killed, 0);
  assert.deepEqual(all.remaining, [job.id]);
  const shutdown = srv.close();
  assert.equal((await request("/jobs/start", cmd)).status, 403);
  assert.equal((await shutdown).ok, false);
  assert.equal((await request("/health")).runningCount, 1);
  assert.equal(children.length, 1);
  children[0].emit("close", null);
  assert.equal((await request("/kill-all", {})).status, 200);
  assert.equal((await srv.close()).ok, true);
});
