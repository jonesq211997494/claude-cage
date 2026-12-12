import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { createAccountManager } from "../claude-accounts.mjs";
import { createAccountChanges } from "../account-changes.mjs";
import { loginRef, sameLink, canAuthorize, seatBlock, changeBlock, changePrompt, historyScope } from "../public/account-flow.mjs";

const url = state => `https://claude.ai/oauth/authorize?state=${state}`;
function loginFixture(isVmRunning) {
  const children = [];
  const manager = createAccountManager({
    isVmRunning,
    sshRun: async () => ({ ok: true, stdout: "ROOT" }),
    spawnSsh() {
      const child = new EventEmitter();
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      child.writes = [];
      child.stdin = Object.assign(new EventEmitter(), {
        writable: true, write: line => child.writes.push(JSON.parse(line)), end() {},
      });
      child.kill = () => {};
      child.event = event => child.stdout.emit("data", Buffer.from(JSON.stringify(event) + "\n"));
      children.push(child);
      return child;
    },
  });
  async function start(id = "work", gate = true) {
    const pending = manager.startLogin({ id, method: "sso" });
    await new Promise(resolve => setImmediate(resolve));
    const child = children.at(-1);
    if (gate) child.event({ t: "preflight", ok: true });
    child.event({ t: "url", url: url("first") });
    return { child, login: (await pending).login };
  }
  return { manager, children, start };
}

test("account recovery reserves before the host check and invalidates a pending start on reconnect", async () => {
  let release;
  const { manager, children } = loginFixture(() => new Promise(resolve => { release = resolve; }));
  const starting = manager.startLogin({ id: "work" });
  const recovered = manager.getLoginStatus();
  assert.equal(recovered.accountId, "work");
  assert.equal(recovered.status, "starting");
  assert.equal((await manager.startLogin({ id: "default" })).ok, false);
  assert.equal((await manager.switchAccount({ id: "default" })).code, "SEAT_BUSY");
  manager.resetEnsured();
  release(true);
  assert.equal((await starting).ok, false);
  assert.equal(manager.getLoginStatus().status, "idle");
  assert.equal(children.length, 0);
});

test("account recovery requires preflight and binds input to the current account, session and URL revision", async () => {
  const { manager, start } = loginFixture();
  const { child, login } = await start("work", false);
  assert.equal(login.oauthUrl, "");
  assert.equal(manager.sendLoginInput({ ...loginRef(login), code: "test" }).ok, false);
  child.event({ t: "preflight", ok: true });
  const recovered = manager.getLoginStatus();
  assert.equal(recovered.method, "sso");
  assert.ok(canAuthorize(recovered, "work"));
  assert.ok(!canAuthorize(recovered, "default"));
  child.event({ t: "url", url: url("first") });
  assert.ok(sameLink(recovered, manager.getLoginStatus()));
  child.event({ t: "url", url: url("second") });
  const latest = manager.getLoginStatus();
  assert.ok(!sameLink(latest, recovered));
  const input = { ...loginRef(latest), code: "simulated#second" };
  for (const patch of [loginRef(recovered), { sessionId: "old" }, { accountId: "default" },
    { linkRevision: undefined }, { code: "test#first" }, { code: "test\nextra" }, { code: "a".repeat(4097) }]) {
    assert.equal(manager.sendLoginInput({ ...input, ...patch }).ok, false);
  }
  assert.equal(child.writes.length, 0);
  assert.ok(manager.sendLoginInput(input).ok);
  assert.equal(manager.sendLoginInput(input).ok, false);
  assert.equal(child.writes.length, 1);
  child.event({ t: "out", text: input.code });
  child.event({ t: "url", url: url("late") });
  child.stderr.emit("data", Buffer.from(input.code));
  assert.equal(manager.getLoginStatus().status, "submitting");
  assert.equal(manager.getLoginStatus().oauthUrl, "");
  child.event({ t: "exit", code: 0 });
  child.emit("close", 0);
  assert.equal(manager.getLoginStatus().status, "succeeded");
  assert.ok(!JSON.stringify(manager.getLoginStatus()).includes(input.code));
});

test("account recovery expires a waiting link even when the remote exit event is lost", async t => {
  const { manager, start } = loginFixture();
  const { login, child } = await start();
  t.mock.method(Date, "now", () => login.startedAt + 600_000);
  const expired = manager.getLoginStatus();
  assert.equal(expired.oauthUrl, "");
  assert.ok(!canAuthorize(expired, "work"));
  assert.equal(manager.sendLoginInput({ ...loginRef(login), code: "test#first" }).ok, false);
  assert.equal(child.writes.length, 0);
  manager.cancelLogin(loginRef(login));
  child.emit("close", 130);
});

test("account recovery ignores cancelled child events and stale references even for the same target", async () => {
  const { manager, start } = loginFixture();
  const first = await start();
  const ref = loginRef(first.login);
  assert.equal(manager.cancelLogin({ ...ref, accountId: "default" }).ok, false);
  assert.ok(manager.cancelLogin(ref).ok);
  first.child.event({ t: "exit", code: 0 });
  assert.equal(manager.getLoginStatus().status, "cancelled");
  assert.equal(manager.getLoginStatus().oauthUrl, "");
  assert.equal((await manager.startLogin({ id: "work" })).ok, false);
  first.child.emit("close", 0);
  const next = await start();
  assert.notEqual(ref.sessionId, next.login.sessionId);
  first.child.event({ t: "url", url: url("late") });
  assert.equal(manager.cancelLogin(ref).ok, false);
  assert.equal(manager.sendLoginInput({ ...ref, code: "test" }).ok, false);
  assert.ok(sameLink(manager.getLoginStatus(), next.login));
  assert.equal(next.child.writes.length, 0);
  manager.resetEnsured();
  next.child.emit("close", 0);
  assert.equal(manager.getLoginStatus().status, "idle");
});

const idle = { anyBusy: false, collabBusy: false, ptyClaudeBusy: false, desktopRunning: false,
  desktopStarting: false, strayClaudeRunning: false, localVmActive: false, desktopPids: [], claudeCliPids: [] };
function fixture() {
  const state = { local: false, seat: idle, data: { ok: true, activeId: "default", sharedHistory: false,
    accounts: [{ id: "default", name: "main" }, { id: "work", name: "other", createdAt: 1 }], seat: idle } };
  const changes = createAccountChanges({ readStatus: async () => state.data,
    readSeat: async () => state.seat, localBusy: () => state.local });
  async function confirm(body = { id: "work" }) {
    const view = await changes.status();
    return { ...body, confirmed: true, accountRevision: view.accountRevision,
      expectedActiveId: view.activeId, expectedSharedHistory: view.sharedHistory };
  }
  return { state, changes, confirm };
}

test("account change refuses incomplete, busy and unknown seats including the independent check", async () => {
  assert.equal(seatBlock(idle), "");
  for (const seat of [undefined, {}, { ...idle, unknown: true }, { ...idle, error: "offline" },
    { ...idle, anyBusy: undefined }, { ...idle, claudeCliPids: [1] }, { ...idle, desktopPids: [2] },
    ...Object.keys(idle).filter(k => idle[k] === false).map(k => ({ ...idle, [k]: true }))]) {
    assert.ok(seatBlock(seat));
    const { state, changes, confirm } = fixture();
    const body = await confirm();
    state.seat = seat;
    let calls = 0;
    assert.equal((await changes.change("switch", body, () => calls++)).ok, false);
    assert.equal(calls, 0);
  }
});

test("account change requires a fresh confirmation, consumes it once and excludes concurrent requests", async () => {
  const { state, changes, confirm } = fixture();
  const body = await confirm();
  let calls = 0;
  const apply = async () => { calls++; return { ...state.data, activeId: "work" }; };
  assert.equal((await changes.change("switch", { ...body, confirmed: false }, apply)).ok, false);
  const first = changes.change("switch", body, apply);
  assert.ok(changes.busy());
  assert.equal((await changes.change("switch", body, apply)).code, "SEAT_BUSY");
  assert.equal((await changes.status()).ok, false);
  const changed = await first;
  assert.equal(changed.activeId, "work");
  assert.notEqual(changed.accountRevision, body.accountRevision);
  assert.equal((await changes.change("switch", body, apply)).ok, false);
  assert.equal(calls, 1);
});

test("account change rejects a replacement account, scope drift, reconnect, active removal and local use", async () => {
  for (const scenario of ["recreated", "scope", "reconnect", "active", "local", "login"]) {
    const { changes, state, confirm } = fixture();
    const body = await confirm();
    if (scenario === "recreated") state.data.accounts[1].createdAt++;
    if (scenario === "scope") state.data.sharedHistory = true;
    if (scenario === "reconnect") changes.invalidate();
    if (scenario === "active") body.id = "default";
    if (scenario === "local") state.local = true;
    if (scenario === "login") state.data.login = { active: true };
    let calls = 0;
    const result = await changes.change(scenario === "active" ? "remove" : "switch", body, () => calls++);
    assert.equal(result.ok, false, scenario);
    assert.equal(calls, 0, scenario);
  }
});

test("account change handles unknown or inconsistent results without retry and only unlocks after a fresh status", async () => {
  for (const scenario of ["timeout", "unchanged", "add", "history"]) {
    const { changes, state, confirm } = fixture();
    const body = await confirm({ id: "new", activate: true, enabled: true });
    const action = scenario === "history" ? "shared-history" : scenario === "add" ? "add" : "switch";
    if (action === "switch") body.id = "work";
    let calls = 0;
    const apply = async () => {
      calls++;
      if (scenario === "timeout") throw new Error("timeout");
      return { ...state.data, addedId: "new" };
    };
    assert.equal((await changes.change(action, body, apply)).code, "RESULT_UNKNOWN");
    assert.equal((await changes.change(action, body, apply)).ok, false);
    state.data.seat = null;
    assert.ok(changeBlock(await changes.status()));
    state.data.seat = idle;
    const fresh = await changes.status();
    assert.equal(fresh.resultUnknown, false);
    assert.notEqual(fresh.accountRevision, body.accountRevision);
    assert.equal(calls, 1);
  }
});

test("account status withholds confirmation for uncertain seats and conflicting account identities", async () => {
  for (const scenario of ["seat", "duplicate", "active", "missing"]) {
    const { state, changes, confirm } = fixture();
    const previous = await confirm();
    if (scenario === "seat") state.seat = null;
    if (scenario === "duplicate") state.data.accounts.push({ id: "work" });
    if (scenario === "active") state.data.accounts[1].active = true;
    if (scenario === "missing") state.data.activeId = "missing";
    const view = await changes.status();
    assert.equal(view.accountRevision, null, scenario);
    assert.ok(changeBlock(view), scenario);
    assert.equal((await changes.change("switch", previous, assert.fail)).code, "STATE_CHANGED");
  }
});

test("account change consumes a busy confirmation and refuses destructive removal", async () => {
  const { state, changes, confirm } = fixture();
  const body = await confirm();
  let calls = 0;
  const apply = () => calls++;
  state.local = true;
  assert.equal((await changes.change("switch", body, apply)).code, "SEAT_BUSY");
  state.local = false;
  assert.equal((await changes.change("switch", body, apply)).code, "STATE_CHANGED");
  const removal = await confirm({ id: "work", purgeFiles: true });
  assert.equal((await changes.change("remove", removal, apply)).code, "STATE_CHANGED");
  assert.equal(calls, 0);
});

test("account change aborts if the connection changes during the final seat check", async () => {
  const { state, changes, confirm } = fixture();
  const body = await confirm();
  let release;
  state.seat = new Promise(resolve => { release = resolve; });
  let calls = 0;
  const pending = changes.change("switch", body, () => calls++);
  await new Promise(resolve => setImmediate(resolve));
  changes.invalidate();
  release(idle);
  assert.equal((await pending).code, "STATE_CHANGED");
  assert.equal(calls, 0);
  assert.equal(changes.busy(), false);
});

test("account activation cannot confirm an unexpected added ID even if it is active", async () => {
  const { state, changes, confirm } = fixture();
  const body = await confirm({ id: "new", activate: true });
  const result = await changes.change("add", body, async () => ({ ...state.data,
    accounts: [...state.data.accounts, { id: "other" }], activeId: "other", addedId: "other" }));
  assert.equal(result.code, "RESULT_UNKNOWN");
  state.seat = null;
  const view = await changes.status();
  assert.equal(view.resultUnknown, true);
  assert.equal(view.accountRevision, null);
});

test("account prompts distinguish shared, isolated and unknown history and explain irreversible merging", () => {
  assert.match(historyScope(undefined), /未知/);
  assert.match(changePrompt({ activeId: "default", sharedHistory: false }, "switch", "work"), /work[\s\S]*隔离/);
  assert.match(changePrompt({ sharedHistory: true }, "shared-history", false), /不会按来源拆分/);
  assert.match(changePrompt({ sharedHistory: false }, "shared-history", true), /覆盖.*不会还原.*备份/);
  assert.match(historyScope(true), /所有受管 CLI 账号/);
});
