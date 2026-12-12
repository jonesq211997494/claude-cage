import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { checkCommandSafety, resolveExecCwd, createLocalExecServer } from "../win-local-exec.mjs";

function makeTempWorkspace() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "cage-lex-test-"));
  const rwDir = path.join(base, "proj-rw");
  const subDir = path.join(rwDir, "sub");
  const roDir = path.join(base, "proj-ro");
  const outsideDir = path.join(base, "outside");
  fs.mkdirSync(subDir, { recursive: true });
  fs.mkdirSync(roDir, { recursive: true });
  fs.mkdirSync(outsideDir, { recursive: true });
  const mounts = [
    { id: "m1", name: "proj-rw", localPath: rwDir, readOnly: false },
    { id: "m2", name: "proj-ro", localPath: roDir, readOnly: true }
  ];
  return { base, rwDir, subDir, roDir, outsideDir, mounts };
}

test("checkCommandSafety allows normal dev/GPU commands and blocks destructive host commands", () => {
  assert.equal(checkCommandSafety("python train.py --epochs 5").ok, true);
  assert.equal(checkCommandSafety("nvidia-smi --query-gpu=name --format=csv").ok, true);
  assert.equal(checkCommandSafety("node -e \"console.log('你好')\"").ok, true);

  assert.equal(checkCommandSafety("").ok, false);
  assert.equal(checkCommandSafety("a".repeat(17000)).ok, false);
  assert.equal(checkCommandSafety("echo hi\0bad").ok, false);
  assert.equal(checkCommandSafety("format C: /fs:NTFS").ok, false);
  assert.equal(checkCommandSafety("diskpart /s wipe.txt").ok, false);
  assert.equal(checkCommandSafety("shutdown /s /t 0").ok, false);
  assert.equal(checkCommandSafety("Restart-Computer -Force").ok, false);
  assert.equal(checkCommandSafety("rm -rf /").ok, false);
  assert.equal(checkCommandSafety("Remove-Item -Recurse -Force C:\\Windows").ok, false);
  assert.equal(checkCommandSafety("net user admin 123456 /add").ok, false);
  assert.equal(checkCommandSafety("Set-ExecutionPolicy Unrestricted").ok, false);
});

test("resolveExecCwd validates VPS mount paths, Windows paths, traversal, and readOnly policy", () => {
  const { base, rwDir, subDir, roDir, outsideDir, mounts } = makeTempWorkspace();
  try {
    // Empty cwd defaults to first writable mount
    const def = resolveExecCwd("", mounts);
    assert.equal(def.ok, true);
    assert.equal(def.mountName, "proj-rw");
    assert.equal(def.remotePath, "/home/dev/win-mount/proj-rw");

    // VPS mount path & nested subfolder
    const sub = resolveExecCwd("/home/dev/win-mount/proj-rw/sub", mounts);
    assert.equal(sub.ok, true);
    assert.equal(sub.localCwd.toLowerCase(), fs.realpathSync.native(subDir).toLowerCase());
    assert.equal(sub.remotePath, "/home/dev/win-mount/proj-rw/sub");

    // Direct Windows subfolder path
    const winSub = resolveExecCwd(subDir, mounts);
    assert.equal(winSub.ok, true);
    assert.equal(winSub.remotePath, "/home/dev/win-mount/proj-rw/sub");

    // Reject path traversal & unmounted paths
    assert.equal(resolveExecCwd("/home/dev/win-mount/proj-rw/../outside", mounts).ok, false);
    assert.equal(resolveExecCwd("/home/dev/win-mount/other", mounts).ok, false);
    assert.equal(resolveExecCwd("/home/dev/win-mount", mounts).ok, false);
    assert.equal(resolveExecCwd("/etc", mounts).ok, false);
    assert.equal(resolveExecCwd(outsideDir, mounts).ok, false);
    assert.equal(resolveExecCwd("", []).ok, false);

    // Read-only policy enforced by default, overridable via config
    assert.equal(resolveExecCwd("/home/dev/win-mount/proj-ro", mounts, { allowReadOnly: false }).ok, false);
    const roAllowed = resolveExecCwd(roDir, mounts, { allowReadOnly: true });
    assert.equal(roAllowed.ok, true);
    assert.equal(roAllowed.readOnly, true);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("createLocalExecServer enforces auth, master toggle, sync UTF-8 exec, background job logs and kill", async () => {
  const { base, rwDir, outsideDir, mounts } = makeTempWorkspace();
  let enabled = true;
  const srv = createLocalExecServer({
    port: 0,
    token: "test-secret-token-123456",
    getMounts: () => mounts,
    getConfig: () => ({ enabled, allowReadOnlyExec: false })
  });

  try {
    const addr = await srv.listen();
    const baseUrl = `http://127.0.0.1:${addr.port}`;
    const authHeaders = {
      "X-Cage-Exec-Token": "test-secret-token-123456",
      "Content-Type": "application/json"
    };

    // 1. Unauthorized request -> 401
    const unauth = await fetch(`${baseUrl}/health`);
    assert.equal(unauth.status, 401);

    // 2. Authorized /health -> 200
    const healthRes = await fetch(`${baseUrl}/health`, { headers: { Authorization: "Bearer test-secret-token-123456" } });
    assert.equal(healthRes.status, 200);
    const health = await healthRes.json();
    assert.equal(health.ok, true);
    assert.equal(health.authorizedCount, 2);

    // 3. Blocked command & unauthorized dir -> 403
    const badCmd = await fetch(`${baseUrl}/exec`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ command: "diskpart", cwd: "/home/dev/win-mount/proj-rw" })
    });
    assert.equal(badCmd.status, 403);

    const badDir = await fetch(`${baseUrl}/exec`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ command: "echo hi", cwd: outsideDir })
    });
    assert.equal(badDir.status, 403);

    // 4. Master toggle OFF -> 403
    enabled = false;
    const offRes = await fetch(`${baseUrl}/exec`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ command: "echo hi", cwd: "/home/dev/win-mount/proj-rw" })
    });
    assert.equal(offRes.status, 403);
    enabled = true;

    // 5. Real synchronous UTF-8 execution (Chinese + cwd verification)
    const execRes = await fetch(`${baseUrl}/exec`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        command: `Write-Output "测试中文_OK_" ; Write-Output (Get-Location).Path`,
        cwd: "/home/dev/win-mount/proj-rw",
        timeoutSec: 20
      })
    });
    assert.equal(execRes.status, 200);
    const execJson = await execRes.json();
    assert.equal(execJson.ok, true);
    assert.equal(execJson.exitCode, 0);
    assert.match(execJson.stdout, /测试中文_OK_/);
    assert.ok(execJson.stdout.toLowerCase().includes(path.basename(rwDir).toLowerCase()));
    assert.ok(!String(execJson.stderr || "").includes("CLIXML"), "PowerShell stderr must not contain CLIXML progress noise");

    // 6. Background job start, logs, and process-tree kill
    const bgRes = await fetch(`${baseUrl}/jobs/start`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        command: `Write-Output "BG_STARTED"; Start-Sleep -Seconds 30`,
        cwd: "/home/dev/win-mount/proj-rw"
      })
    });
    assert.equal(bgRes.status, 200);
    const bgJson = await bgRes.json();
    assert.equal(bgJson.ok, true);
    const jobId = bgJson.job.id;
    assert.equal(bgJson.job.status, "running");

    await new Promise((r) => setTimeout(r, 400));
    const logsRes = await fetch(`${baseUrl}/jobs/${encodeURIComponent(jobId)}/logs`, { headers: authHeaders });
    assert.equal(logsRes.status, 200);
    const logsJson = await logsRes.json();
    assert.equal(logsJson.job.id, jobId);

    const killRes = await fetch(`${baseUrl}/jobs/${encodeURIComponent(jobId)}/kill`, {
      method: "POST",
      headers: authHeaders,
      body: "{}"
    });
    assert.equal(killRes.status, 200);
    const killJson = await killRes.json();
    assert.equal(killJson.ok, true);
    assert.equal(killJson.job.status, "killed");
  } finally {
    await srv.close();
    fs.rmSync(base, { recursive: true, force: true });
  }
});
