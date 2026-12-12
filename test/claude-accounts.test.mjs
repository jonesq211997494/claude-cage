import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import {
  stripAnsi,
  extractOAuthUrls,
  detectCodePrompt,
  validateAccountId,
  createAccountManager,
} from "../claude-accounts.mjs";
import { writeAccountStatusSnapshot, readAccountStatusSnapshot } from "../collab/cage-auth-probe.mjs";
import { serve } from "../collab/acp-server.mjs";

function makeFakeChild() {
  const child = new EventEmitter();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.stdinChunks = [];
  child.killed = false;
  child.stdin = {
    writable: true,
    write(chunk) {
      child.stdinChunks.push(String(chunk));
      return true;
    },
    end(chunk) {
      if (chunk !== undefined) child.stdinChunks.push(String(chunk));
      this.writable = false;
    },
  };
  child.kill = () => {
    child.killed = true;
  };
  return child;
}

test("pure helpers strip ANSI, extract OAuth URLs, detect prompts, validate IDs", () => {
  assert.equal(stripAnsi("\x1b[32mhello\x1b[0m world"), "hello world");

  const urls = extractOAuthUrls(
    "Visit:\r\n\x1b[36mhttps://claude.ai/oauth/authorize?state=abc123&code_challenge=xyz\x1b[0m.\n" +
    "Console: https://console.anthropic.com/oauth/authorize?foo=1\n" +
    "Duplicate: https://claude.ai/oauth/authorize?state=abc123&code_challenge=xyz"
  );
  assert.deepEqual(urls, [
    "https://claude.ai/oauth/authorize?state=abc123&code_challenge=xyz",
    "https://console.anthropic.com/oauth/authorize?foo=1",
  ]);

  assert.equal(detectCodePrompt("Paste code here if prompted > "), true);
  assert.equal(detectCodePrompt("Opening browser to sign in…"), false);

  assert.equal(validateAccountId("default", { allowDefault: true }), true);
  assert.equal(validateAccountId("default", { allowDefault: false }), false);
  assert.equal(validateAccountId("work-max_2", { allowDefault: false }), true);
  assert.equal(validateAccountId("../etc", { allowDefault: true }), false);
  assert.equal(validateAccountId("WorkUpper", { allowDefault: false }), false);
  assert.equal(validateAccountId("a".repeat(33), { allowDefault: false }), false);
});

test("account manager CRUD, stdin-only API env passing, and seat-busy rejection", async () => {
  const sshCalls = [];
  const spawnCalls = [];
  let stateChanges = 0;

  const mgr = createAccountManager({
    sshRun: async (cmd) => {
      sshCalls.push(cmd);
      if (cmd.includes("CLAUDE_CAGE_ACCOUNT_VERSION=2")) {
        return { ok: true, stdout: "ROOT\n", stderr: "" };
      }
      if (cmd.includes(" 'status'")) {
        return {
          ok: true,
          stdout: JSON.stringify({
            ok: true,
            activeId: "default",
            accounts: [{ id: "default", name: "默认主号", loggedIn: false, active: true }],
          }) + "\n",
          stderr: "",
        };
      }
      if (cmd.includes(" 'switch'")) {
        return {
          ok: false,
          code: 2,
          stdout: JSON.stringify({ ok: false, code: "SEAT_BUSY", error: "协同忙" }) + "\n",
          stderr: "",
        };
      }
      return { ok: true, stdout: JSON.stringify({ ok: true, activeId: "work", accounts: [] }) + "\n", stderr: "" };
    },
    spawnSsh: (cmd) => {
      spawnCalls.push(cmd);
      const child = makeFakeChild();
      setImmediate(() => {
        child.stdout.write(JSON.stringify({ ok: true, activeId: "default", accounts: [] }) + "\n");
        child.emit("close", 0);
      });
      return child;
    },
    onStateChanged: () => { stateChanges++; },
  });

  const st = await mgr.getStatus();
  assert.equal(st.ok, true);
  assert.equal(st.activeId, "default");
  assert.equal(st.login.active, false);

  // Removing default is rejected client-side without touching VPS
  const rmDef = await mgr.removeAccount({ id: "default" });
  assert.equal(rmDef.ok, false);

  // Switch returning SEAT_BUSY preserves error code and does not invalidate state
  const sw = await mgr.switchAccount({ id: "work" });
  assert.equal(sw.ok, false);
  assert.equal(sw.code, "SEAT_BUSY");
  assert.equal(stateChanges, 0);

  // API key must ONLY be sent via stdin JSON, never in SSH command args!
  const secretKey = "sk-ant-api03-SUPERSECRETKEY9999";
  const envRes = await mgr.setAccountEnv({ id: "default", apiKey: secretKey, baseUrl: "https://api.anthropic.com" });
  assert.equal(envRes.ok, true);
  assert.equal(stateChanges, 1);
  assert.equal(spawnCalls.length, 1);
  assert.equal(spawnCalls[0].includes(secretKey), false, "API key leaked into SSH command argv!");

  // Shared history toggle forwards --enabled flag and notifies state change
  const shRes = await mgr.setSharedHistory({ enabled: true });
  assert.equal(shRes.ok, true);
  assert.equal(stateChanges, 2);
  assert.ok(sshCalls.some((c) => c.includes("'set-shared-history'") && c.includes("'true'")));
});

test("interactive OAuth login captures URL, submits code without logging secret, and finishes cleanly", async () => {
  let stateChanges = 0;
  let lastChild = null;

  const mgr = createAccountManager({
    sshRun: async (cmd) => {
      if (cmd.includes("CLAUDE_CAGE_ACCOUNT_VERSION=2")) return { ok: true, stdout: "ROOT\n", stderr: "" };
      return { ok: true, stdout: "{}", stderr: "" };
    },
    spawnSsh: () => {
      lastChild = makeFakeChild();
      setImmediate(() => {
        lastChild.stdout.write(JSON.stringify({ t: "preflight", ok: true, detail: "[PREFLIGHT-PASS] TW AS3462" }) + "\n");
        lastChild.stdout.write(JSON.stringify({ t: "url", url: "https://claude.ai/oauth/authorize?code=test123" }) + "\n");
        lastChild.stdout.write(JSON.stringify({ t: "out", text: "Paste code here if prompted > " }) + "\n");
      });
      return lastChild;
    },
    onStateChanged: () => { stateChanges++; },
  });

  const started = await mgr.startLogin({ id: "default", method: "claudeai" });
  assert.equal(started.ok, true);
  assert.equal(started.login.active, true);
  assert.equal(started.login.status, "waiting");
  assert.equal(started.login.preflightOk, true);
  assert.equal(started.login.oauthUrl, "https://claude.ai/oauth/authorize?code=test123");

  // Second concurrent startLogin must be blocked
  const dup = await mgr.startLogin({ id: "default" });
  assert.equal(dup.ok, false);

  // Submit authorization code
  const authCode = "MY-SECRET-OAUTH-CODE#98765";
  const sent = mgr.sendLoginInput({ code: authCode });
  assert.equal(sent.ok, true);
  assert.equal(sent.login.status, "submitting");
  assert.equal(lastChild.stdinChunks.some((c) => c.includes(authCode)), true);
  // Raw code must NEVER appear in exposed login logs
  assert.equal(sent.login.logs.join("\n").includes(authCode), false);

  // Remote process finishes with code 0
  lastChild.stdout.write(JSON.stringify({ t: "exit", code: 0 }) + "\n");
  lastChild.emit("close", 0);
  const finalState = mgr.getLoginStatus();
  assert.equal(finalState.active, false);
  assert.equal(finalState.status, "succeeded");
  assert.equal(stateChanges, 1);
});

test("interactive OAuth login handles preflight failure and explicit cancel cleanly", async () => {
  let child1 = null;
  let child2 = null;
  let n = 0;

  const mgr = createAccountManager({
    sshRun: async () => ({ ok: true, stdout: "ROOT\n", stderr: "" }),
    spawnSsh: () => {
      n++;
      const ch = makeFakeChild();
      if (n === 1) {
        child1 = ch;
        setImmediate(() => {
          ch.stdout.write(JSON.stringify({ t: "preflight", ok: false, detail: "tun0 down" }) + "\n");
          ch.stdout.write(JSON.stringify({ t: "error", message: "轨道 1 防封检查未通过: tun0 down" }) + "\n");
          ch.stdout.write(JSON.stringify({ t: "exit", code: 1 }) + "\n");
          ch.emit("close", 1);
        });
      } else {
        child2 = ch;
        setImmediate(() => {
          ch.stdout.write(JSON.stringify({ t: "url", url: "https://claude.ai/oauth/authorize?cancel=1" }) + "\n");
        });
      }
      return ch;
    },
  });

  const failed = await mgr.startLogin({ id: "default" });
  assert.equal(failed.ok, false);
  assert.equal(failed.login.status, "failed");
  assert.equal(failed.login.preflightOk, false);
  assert.ok(failed.error.includes("tun0 down"));

  const ok2 = await mgr.startLogin({ id: "default" });
  assert.equal(ok2.ok, true);
  assert.equal(ok2.login.status, "waiting");
  const cancelled = mgr.cancelLogin();
  assert.equal(cancelled.ok, true);
  assert.equal(cancelled.login.status, "cancelled");
  assert.equal(child2.stdinChunks.some((c) => c.includes('"cancel"')), true);
});

test("non-secret account snapshot cache and ACP initialize detect-only cageAuth probe", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cage-snap-"));
  try {
    const snap = writeAccountStatusSnapshot(dir, {
      ok: true,
      activeId: "default",
      sharedHistory: true,
      accounts: [{
        id: "default",
        name: "默认主号",
        loggedIn: true,
        email: "user@example.com",
        subscriptionType: "pro",
        authMethod: "claude.ai",
        apiKey: "sk-ant-MUST-NOT-BE-STORED",
      }],
    });
    assert.equal(snap.loggedIn, true);
    assert.equal(snap.email, "user@example.com");
    const rawText = fs.readFileSync(path.join(dir, "account-status.json"), "utf8");
    assert.equal(rawText.includes("MUST-NOT-BE-STORED"), false);
    const loaded = readAccountStatusSnapshot(dir);
    assert.equal(loaded.subscriptionType, "pro");

    // ACP initialize only invokes probeAuth during detect (auth.terminal === true)
    let probeCalls = 0;
    const runInit = async (isDetect) => {
      const inp = new PassThrough();
      const out = new PassThrough();
      let buf = "";
      out.on("data", (d) => { buf += d.toString("utf8"); });
      serve({
        stateDir: dir,
        runTurn: async () => {},
        probeAuth: async () => {
          probeCalls++;
          return { ok: true, loggedIn: true, activeId: "default", activeName: "默认主号", subscriptionType: "pro", email: "user@example.com", sharedHistory: true };
        },
        input: inp,
        output: out,
      });
      inp.end(JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: 1, clientCapabilities: isDetect ? { auth: { terminal: true } } : {} },
      }) + "\n");
      await new Promise((r) => setTimeout(r, 40));
      return JSON.parse(buf.trim());
    };
    const rNormal = await runInit(false);
    assert.equal(probeCalls, 0);
    assert.equal(rNormal.result._meta, undefined);
    const rDetect = await runInit(true);
    assert.equal(probeCalls, 1);
    assert.equal(rDetect.result._meta.cageAuth.loggedIn, true);
    assert.equal(rDetect.result._meta.cageAuth.email, "user@example.com");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
