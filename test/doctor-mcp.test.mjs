import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import {
  parseLastJsonLine,
  parseClaudeMcpListOutput,
  validateMcpAddPayload,
  normalizeAccountQuotaPayload,
  createDoctorAndMcp,
} from "../cage-doctor-mcp.mjs";
import { startWinWebDavServer } from "../win-webdav.mjs";

function makeFakeChild(exitCode = 0, stdoutText = "") {
  const ch = new EventEmitter();
  ch.stdout = new PassThrough();
  ch.stderr = new PassThrough();
  ch.stdinChunks = [];
  ch.stdin = {
    write(d) { ch.stdinChunks.push(String(d)); return true; },
    end(d) { if (d !== undefined) ch.stdinChunks.push(String(d)); },
  };
  ch.kill = () => {};
  setImmediate(() => {
    if (stdoutText) ch.stdout.write(stdoutText);
    ch.emit("close", exitCode);
  });
  return ch;
}

test("parseLastJsonLine ignores noisy SSH banners and extracts valid JSON", () => {
  const noisy = "Warning: Permanently added host\nSome bashrc notice\n{\"ok\":true,\"count\":3}\n";
  assert.deepEqual(parseLastJsonLine(noisy, null), { ok: true, count: 3 });
  assert.deepEqual(parseLastJsonLine("not json at all", { fallback: 1 }), { fallback: 1 });
});

test("parseClaudeMcpListOutput parses connected, failed, and cloud MCP servers", () => {
  const sample = [
    "Checking MCP server health…",
    "claude.ai Claude Docs: https://api.anthropic.com/v1/pages/mcp - ✔ Connected",
    "context7: npx -y @upstash/context7-mcp - ✓ Connected",
    "broken-srv: node bad.js - ✗ Failed to connect",
  ].join("\n");
  const map = parseClaudeMcpListOutput(sample);
  assert.equal(map.get("claude.ai Claude Docs").status, "connected");
  assert.equal(map.get("context7").status, "connected");
  assert.equal(map.get("broken-srv").status, "failed");
});

test("validateMcpAddPayload validates stdio/http configs and blocks invalid input", () => {
  const okStdio = validateMcpAddPayload({
    name: "context7",
    transport: "stdio",
    command: "npx",
    args: "-y @upstash/context7-mcp",
    env: { CONTEXT7_API_KEY: "secret-123" },
  });
  assert.equal(okStdio.ok, true);
  assert.deepEqual(okStdio.config, {
    type: "stdio",
    command: "npx",
    args: ["-y", "@upstash/context7-mcp"],
    env: { CONTEXT7_API_KEY: "secret-123" },
  });

  const okHttp = validateMcpAddPayload({
    name: "remote-docs",
    transport: "http",
    url: "https://example.com/mcp",
    headers: { Authorization: "Bearer tok" },
  });
  assert.equal(okHttp.ok, true);
  assert.equal(okHttp.config.type, "http");

  assert.equal(validateMcpAddPayload({ name: "../evil", command: "npx" }).ok, false);
  assert.equal(validateMcpAddPayload({ name: "bad-url", transport: "http", url: "file:///etc/passwd" }).ok, false);
});

test("doctor detects orphan dbus leaks and addMcpServer sends secrets strictly over stdin", async () => {
  const spawnCmds = [];
  let lastChild = null;
  const dm = createDoctorAndMcp({
    sshRun: async (cmd) => {
      if (cmd.includes("ORPHAN_DBUS")) {
        return {
          ok: true,
          stdout: JSON.stringify({
            resolved: "inactive", policy: "ok", uidRule: "ok", route100: "ok",
            cnFonts: 0, dbusCount: 25, portalCount: 12, orphanDbus: 24, orphanPortal: 11,
            winMount: "MOUNTED", seat: { desktopRunning: false, ptyClaudeBusy: false, collabBusy: false, localVmActive: false },
          }) + "\n",
        };
      }
      if (cmd.includes("killed_dbus")) {
        return { ok: true, stdout: JSON.stringify({ ok: true, killedDbus: 24, killedPortals: 11 }) + "\n" };
      }
      if (cmd.includes("mcpServers")) {
        return { ok: true, stdout: JSON.stringify({ ok: true, servers: [], rawList: "" }) + "\n" };
      }
      return { ok: true, stdout: "{}" };
    },
    spawnSsh: (cmd) => {
      spawnCmds.push(cmd);
      lastChild = makeFakeChild(0, "Added MCP\n");
      return lastChild;
    },
    isVmRunning: async () => true,
    getConnMode: () => "vps",
    collectStatus: async () => ({
      singBox: "active", tun: "up", killSwitch: "active", ipv6Disabled: true, dns: "locked",
      timezone: "Asia/Taipei", ipTimezone: "Asia/Taipei", exitIp: "192.0.2.22", country: "TW",
      org: "AS3462 Chunghwa", fraudScore: "0", claudeLoggedIn: true, claudeVersion: "2.1.334",
    }),
    accountManager: {
      getStatus: async () => ({
        ok: true, activeId: "default", sharedHistory: true, sharedSessionCount: 3,
        accounts: [{ id: "default", name: "默认主号", loggedIn: true, email: "a@b.com", subscriptionType: "pro" }],
      }),
    },
    getMountDaemonStatus: async () => ({ running: true, pid: 1234, mounted: true }),
    ensureLiveWinMount: async () => ({ ok: true }),
    loadLiveMounts: () => [{ id: "m1", name: "proj", localPath: "E:\\proj", readOnly: false }],
    readWinProxyCleanStatus: async () => ({ winProxyClean: true, proxyEnable: 0, envDirty: [] }),
    inspectLocalVmTraces: () => ({ knownHostsEntries: 0, vmLogFiles: 0, tempFiles: 0 }),
    cleanLocalVmTraces: async () => ({ knownHostsRemoved: 0, vmLogsRemoved: 0 }),
    resetTunnels: () => {},
    refreshAcpEndpoint: () => {},
  });

  const rep = await dm.runDoctor();
  const dbusCheck = rep.checks.find((c) => c.id === "dbus_leaks");
  assert.equal(dbusCheck.status, "fail");
  assert.equal(dbusCheck.fixAction, "clean-dbus-leaks");

  const fix = await dm.runDoctorFix("clean-dbus-leaks");
  assert.equal(fix.ok, true);
  assert.equal(fix.detail.killedDbus, 24);

  const secret = "MY_SUPER_SECRET_MCP_TOKEN_999";
  const addRes = await dm.addMcpServer({ name: "my-mcp", transport: "stdio", command: "npx", args: ["-y", "foo"], env: { TOKEN: secret } });
  assert.equal(addRes.ok, true);
  assert.equal(spawnCmds[0].includes(secret), false, "MCP secret leaked into SSH command argv!");
  assert.equal(lastChild.stdinChunks.join("").includes(secret), true);
});

test("win-webdav atomic PUT commits cleanly without leaving temp files", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cage-dav-atomic-"));
  const srv = startWinWebDavServer({
    port: 0,
    user: "u",
    pass: "p",
    getMounts: () => [{ name: "proj", localPath: dir, readOnly: false }],
  });
  await new Promise((r) => srv.once("listening", r));
  const { port } = srv.address();
  const auth = "Basic " + Buffer.from("u:p").toString("base64");
  try {
    const code = await new Promise((resolve, reject) => {
      const req = http.request(
        { host: "127.0.0.1", port, method: "PUT", path: "/proj/note.txt", headers: { Authorization: auth } },
        (res) => { res.resume(); res.on("end", () => resolve(res.statusCode)); }
      );
      req.on("error", reject);
      req.end("atomic-content-ok");
    });
    assert.equal(code, 201);
    assert.equal(fs.readFileSync(path.join(dir, "note.txt"), "utf8"), "atomic-content-ok");
    assert.deepEqual(fs.readdirSync(dir), ["note.txt"]);
  } finally {
    srv.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("normalizeAccountQuotaPayload parses five_hour, seven_day, model limits, extra_usage, and breakdown cleanly", () => {
  const out = normalizeAccountQuotaPayload(
    {
      five_hour: { utilization: 26.0, utilization_precise: 25.4, resets_at: "2026-12-07T15:29:59Z" },
      seven_day: { utilization: 14.0, utilization_precise: 13.4, resets_at: "2026-12-07T20:59:59Z" },
      seven_day_sonnet: { utilization_precise: 81.2, resets_at: "2026-12-07T20:59:59Z" },
      extra_usage: { is_enabled: true, utilization: 42.5, used_credits: 4.25, monthly_limit: 10, currency: "USD" },
      seven_day_breakdown: {
        as_of: "2026-12-07T12:40:58Z",
        rows: [
          { key: "claude_code", display_name: "Claude Code", percent: 69, percent_of_limit: 10 },
          { key: "cowork", display_name: "Cowork", percent: 31, percent_of_limit: 4 },
        ],
      },
    },
    { accountId: "default", email: "user@example.com", subscriptionType: "pro" }
  );
  assert.equal(out.ok, true);
  assert.equal(out.supported, true);
  assert.equal(out.fiveHour.percent, 25.4);
  assert.equal(out.fiveHour.remainingPercent, 74.6);
  assert.equal(out.fiveHour.severity, "normal");
  assert.equal(out.sevenDay.percent, 13.4);
  assert.equal(out.modelLimits.length, 1);
  assert.equal(out.modelLimits[0].severity, "warning");
  assert.equal(out.extraUsage.enabled, true);
  assert.equal(out.extraUsage.usedCredits, 4.25);
  assert.equal(out.breakdown.length, 2);
  assert.equal(out.breakdown[0].sharePercent, 69);
});

test("getAccountQuota enforces cache, 15s manual cooldown, cache invalidation, and 429 rate-limit backoff", async () => {
  let calls = 0;
  let mode = "ok";
  const dm = createDoctorAndMcp({
    isVmRunning: async () => true,
    sshRun: async () => {
      calls++;
      if (mode === "no_oauth") {
        return { ok: true, stdout: JSON.stringify({ ok: true, supported: false, reason: "NO_OAUTH_TOKEN", accountId: "api1" }) + "\n" };
      }
      if (mode === "rate_limit") {
        return { ok: true, stdout: JSON.stringify({ ok: false, httpStatus: 429, retryAfter: 120, error: "HTTP 429" }) + "\n" };
      }
      return {
        ok: true,
        stdout: JSON.stringify({
          ok: true,
          supported: true,
          accountId: "default",
          email: "u@example.com",
          subscriptionType: "pro",
          raw: {
            five_hour: { utilization_precise: 25.4, resets_at: "2026-12-07T15:29:59Z" },
            seven_day: { utilization_precise: 13.4, resets_at: "2026-12-07T20:59:59Z" },
          },
        }) + "\n",
      };
    },
  });

  // First call hits VPS
  const q1 = await dm.getAccountQuota({ force: false });
  assert.equal(q1.ok, true);
  assert.equal(q1.fiveHour.percent, 25.4);
  assert.equal(q1.cached, false);
  assert.equal(calls, 1);

  // Second normal call returns cached (0 extra VPS calls)
  const q2 = await dm.getAccountQuota({ force: false });
  assert.equal(q2.cached, true);
  assert.equal(calls, 1);

  // Immediate force=true within 15s cooldown is safely throttled (0 extra VPS calls)
  const q3 = await dm.getAccountQuota({ force: true });
  assert.equal(q3.cached, true);
  assert.equal(q3.throttled, true);
  assert.equal(calls, 1);

  // After cache invalidation (e.g. account switch), hits VPS again
  dm.invalidateQuotaCache();
  mode = "no_oauth";
  const q4 = await dm.getAccountQuota({ force: false });
  assert.equal(q4.ok, true);
  assert.equal(q4.supported, false);
  assert.equal(calls, 2);

  // 429 backoff triggers and prevents subsequent VPS hits during backoff window
  dm.invalidateQuotaCache();
  mode = "rate_limit";
  const q5 = await dm.getAccountQuota({ force: false });
  assert.equal(q5.ok, false);
  assert.equal(q5.rateLimited, true);
  assert.equal(q5.retryAfterSec, 120);
  assert.equal(calls, 3);

  const q6 = await dm.getAccountQuota({ force: true });
  assert.equal(q6.rateLimited, true);
  assert.equal(calls, 3, "Must not call VPS again while in 429 backoff window");
});
