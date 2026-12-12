// Live non-destructive verification of VPS controlled entrypoint, shared seat locks,
// preflight gate, mount verification, remote ledger recovery, and bwrap sandboxing.
// Only synthetic workspaces are permitted.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { startWinWebDavServer } from '../../win-webdav.mjs';
import { sshTransport } from '../ssh-transport.mjs';
import { PreLaunchFailure } from '../acp-server.mjs';

const base = path.join(process.env.LOCALAPPDATA, 'ClaudeCage');
const cfg = JSON.parse(fs.readFileSync(path.join(base, 'app-config.json'), 'utf8').replace(/^\uFEFF/, ''));
const ssh = path.join(process.env.SystemRoot, 'System32', 'OpenSSH', 'ssh.exe');
const sshBase = [
  '-T', '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes', '-o', 'UpdateHostKeys=no',
  '-o', 'ClearAllForwardings=yes', '-o', 'ForwardAgent=no', '-o', 'IdentitiesOnly=yes',
  '-o', 'ConnectTimeout=10', '-i', cfg.sshKey, '-p', String(cfg.sshPort || 22),
  `dev@${cfg.vmIp}`,
];

function sshBash(script, allowFail = false) {
  return new Promise((resolve, reject) => {
    const child = execFile(ssh, [...sshBase, 'bash -s'], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 30000,
    }, (err, stdout, stderr) => {
      if (!err) return resolve({ ok: true, stdout: String(stdout || ''), stderr: String(stderr || '') });
      if (allowFail) return resolve({ ok: false, code: err.code, stdout: String(stdout || ''), stderr: String(stderr || '') });
      reject(err);
    });
    child.stdin.end(script.replace(/\r\n/g, '\n') + '\n');
  });
}

async function expectPreLaunchBlock(root, { sessionId = crypto.randomUUID(), resume = false, mode = 'ro', model, effort } = {}, pattern) {
  const run = sshTransport(cfg, root);
  let launched = false;
  let caught;
  try {
    await run({
      sessionId,
      resume,
      mode,
      model,
      effort,
      prompt: 'DO NOT SEND IN PHASE 1',
      signal: new AbortController().signal,
      event: () => { throw new Error('unexpected event'); },
      onLaunched: () => { launched = true; },
    });
  } catch (err) {
    caught = err;
  }
  assert.ok(caught instanceof PreLaunchFailure, `expected PreLaunchFailure, got: ${caught}`);
  assert.equal(launched, false, 'onLaunched must NEVER fire when Phase 1 blocks');
  assert.match(caught.message, pattern);
}

const tmpWin = fs.mkdtempSync(path.join(os.tmpdir(), 'cage-vps-verify-'));
const dummyDir = path.join(tmpWin, 'dummy');
const siblingDir = path.join(tmpWin, 'sibling');
fs.mkdirSync(dummyDir);
fs.mkdirSync(siblingDir);
fs.writeFileSync(path.join(dummyDir, 'fictional.txt'), 'hello-from-isolated-dummy');
fs.writeFileSync(path.join(siblingDir, 'secret.txt'), 'must-not-be-visible-in-sandbox');

const dummyName = '__cage_smoke_dummy';
const siblingName = '__cage_smoke_sibling';
const dummyRemote = `/home/dev/win-mount/${dummyName}`;
const siblingRemote = `/home/dev/win-mount/${siblingName}`;
const testSid = crypto.randomUUID();
const davPass = crypto.randomBytes(12).toString('hex');

const origAllowlist = (await sshBash('cat /etc/claude-cage/collab-projects.json 2>/dev/null || echo "[]"')).stdout;
let davSrv = null;
let tunnelProc = null;

try {
  // Pre-check: ensure no live user session is running on VPS
  const initSeat = JSON.parse((await sshBash('/usr/local/libexec/claude-cage-seat status')).stdout);
  assert.equal(initSeat.anyBusy, false, `VPS has an active session; aborting live test safely: ${JSON.stringify(initSeat)}`);

  // 1. Unbound project -> blocked: unbound
  await expectPreLaunchBlock(dummyRemote, {}, /远端未绑定此项目/);
  console.log('PASS 1: unbound project rejected before prompt handoff');

  // 2. Allowlisted project, NOT mounted -> blocked: mount
  const allowPayload = JSON.stringify([{ path: dummyRemote, mode: 'ro' }], null, 2);
  await sshBash(`printf '%s\\n' '${allowPayload}' | sudo -n tee /etc/claude-cage/collab-projects.json >/dev/null && sudo -n chown root:root /etc/claude-cage/collab-projects.json && sudo -n chmod 0644 /etc/claude-cage/collab-projects.json`);
  await expectPreLaunchBlock(dummyRemote, {}, /项目挂载未核实/);
  console.log('PASS 2: unmounted allowlisted project rejected with mount check');

  // 3. Bring up temporary WebDAV + reverse SSH tunnel + rclone mount for dummy & sibling ONLY
  davSrv = startWinWebDavServer({
    port: 18925,
    user: 'cage',
    pass: davPass,
    getMounts: () => [
      { name: dummyName, localPath: dummyDir, readOnly: false },
      { name: siblingName, localPath: siblingDir, readOnly: false },
    ],
  });
  await new Promise((resolve, reject) => {
    davSrv.once('listening', resolve);
    davSrv.once('error', reject);
  });

  tunnelProc = spawn(ssh, [
    '-N', '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes', '-o', 'ExitOnForwardFailure=yes',
    '-o', 'IdentitiesOnly=yes', '-i', cfg.sshKey, '-p', String(cfg.sshPort || 22),
    '-R', '127.0.0.1:18925:127.0.0.1:18925', `dev@${cfg.vmIp}`,
  ], { windowsHide: true, stdio: 'ignore' });

  let tunnelUp = false;
  for (let i = 0; i < 20; i++) {
    await new Promise(r => setTimeout(r, 250));
    const chk = await sshBash('ss -ltn | grep -q "127.0.0.1:18925" && echo UP || echo DOWN');
    if (chk.stdout.trim() === 'UP') { tunnelUp = true; break; }
  }
  assert.equal(tunnelUp, true, 'reverse WebDAV tunnel did not come up');

  const mountRes = await sshBash(`/usr/local/bin/claude-win-mount.sh mount cage '${davPass}'`);
  assert.match(mountRes.stdout, /MOUNTED/);

  // Mounted non-allowlisted sibling STILL blocked: unbound
  await expectPreLaunchBlock(siblingRemote, {}, /远端未绑定此项目/);
  // Mounted RO-allowlisted dummy rejects RW request with `readonly`
  await expectPreLaunchBlock(dummyRemote, { mode: 'rw' }, /仅授权只读/);
  // Mounted allowlisted dummy passes allowlist + seat + mount + preflight gate, hits auth check (CLI logged out)
  await expectPreLaunchBlock(dummyRemote, { mode: 'ro', model: 'sonnet', effort: 'high' }, /未登录/);

  // Upgrade dummy allowlist temporarily to RW and verify RW + model + effort passes mode ceiling and reaches auth check
  const rwPayload = JSON.stringify([{ path: dummyRemote, mode: 'rw' }], null, 2);
  await sshBash(`printf '%s\\n' '${rwPayload}' | sudo -n tee /etc/claude-cage/collab-projects.json >/dev/null && sudo -n chown root:root /etc/claude-cage/collab-projects.json && sudo -n chmod 0644 /etc/claude-cage/collab-projects.json`);
  await expectPreLaunchBlock(dummyRemote, { mode: 'rw', model: 'opus', effort: 'xhigh' }, /未登录/);
  console.log('PASS 3: live mount + RO/RW mode ceiling + model/effort + preflight gate passed; non-allowlisted sibling blocked; unauthenticated CLI blocked before prompt');

  // 4. Preflight gate maintenance lock -> blocked: gate
  await sshBash('sudo -n touch /run/claude-cage-network-maintenance');
  try {
    await expectPreLaunchBlock(dummyRemote, {}, /启动门禁拒绝或超时/);
  } finally {
    await sshBash('sudo -n rm -f /run/claude-cage-network-maintenance');
  }
  console.log('PASS 4: Track 1 preflight gate blocks turn when maintenance lock is present');

  // 5. Mutual exclusion matrix (all directions without killing holders)
  // 5a. Hold collab.lock -> Desktop, PTY check, PTY bridge, local-vm-enter, interactive bash, second collab ALL refuse
  const holder = spawn(ssh, [...sshBase, `python3 -c 'import fcntl,os,sys; fd=os.open("/run/claude-cage/collab.lock",os.O_CREAT|os.O_RDWR,0o600); fcntl.flock(fd,fcntl.LOCK_EX); sys.stdout.write("LOCKED\\n"); sys.stdout.flush(); sys.stdin.read()'`], { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
  try {
    let locked = false;
    for (let i = 0; i < 20; i++) {
      await new Promise(r => setTimeout(r, 150));
      const st = JSON.parse((await sshBash('/usr/local/libexec/claude-cage-seat status')).stdout);
      if (st.collabBusy) { locked = true; break; }
    }
    assert.equal(locked, true, 'collab.lock did not become active');

    await expectPreLaunchBlock(dummyRemote, {}, /有其他会话在使用/);
    const deskTry = await sshBash('/usr/local/bin/claude-cage-desktop.sh start 1280 800 1.25', true);
    assert.equal(deskTry.ok, false);
    assert.match(deskTry.stderr, /Collab/);
    const ptyChk = await sshBash('/usr/local/libexec/claude-cage-seat check-for-pty', true);
    assert.equal(ptyChk.ok, false);
    const ptyBridge = await sshBash('python3 /usr/local/bin/vm-pty-bridge.py --claude-seat -- /bin/true');
    const ptyLines = ptyBridge.stdout.trim().split('\n').map(JSON.parse);
    assert.equal(ptyLines.at(-1).t, 'x');
    assert.equal(ptyLines.at(-1).code, 1);
    const vmEnter = await sshBash('/usr/local/libexec/claude-cage-seat local-vm-enter', true);
    assert.equal(vmEnter.ok, false);
    const interactive = await sshBash('/usr/local/libexec/claude-cage-seat run-interactive -- /bin/true', true);
    assert.equal(interactive.ok, false);
    assert.match(interactive.stderr, /Collab/);
    // Confirm holder is STILL alive (nobody killed it!)
    const stillLocked = JSON.parse((await sshBash('/usr/local/libexec/claude-cage-seat status')).stdout);
    assert.equal(stillLocked.collabBusy, true, 'collab lock holder was unexpectedly terminated');
  } finally {
    holder.stdin.end();
    await new Promise(resolve => holder.once('close', resolve));
  }
  console.log('PASS 5a: active collab lock blocks Desktop, PTY, local-VM switch, interactive CLI, and concurrent collab without being killed');

  // 5b. Hold pty-claude.lock via real vm-pty-bridge.py --claude-seat -> collab returns busy
  const ptyHolder = spawn(ssh, [...sshBase, 'python3 /usr/local/bin/vm-pty-bridge.py --claude-seat -- /bin/sleep 15'], { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
  try {
    let ptyBusy = false;
    for (let i = 0; i < 20; i++) {
      await new Promise(r => setTimeout(r, 150));
      const st = JSON.parse((await sshBash('/usr/local/libexec/claude-cage-seat status')).stdout);
      if (st.ptyClaudeBusy) { ptyBusy = true; break; }
    }
    assert.equal(ptyBusy, true, 'pty-claude.lock did not become active');
    await expectPreLaunchBlock(dummyRemote, {}, /有其他会话在使用/);
    const stillPty = JSON.parse((await sshBash('/usr/local/libexec/claude-cage-seat status')).stdout);
    assert.equal(stillPty.ptyClaudeBusy, true, 'PTY Claude holder was unexpectedly terminated');
  } finally {
    ptyHolder.stdin.end();
    await new Promise(resolve => ptyHolder.once('close', resolve));
  }
  console.log('PASS 5b: active PTY Claude lock blocks collab without terminating PTY');

  // 5c. local-vm-active -> collab returns busy
  await sshBash('/usr/local/libexec/claude-cage-seat local-vm-enter');
  try {
    await expectPreLaunchBlock(dummyRemote, {}, /有其他会话在使用/);
  } finally {
    await sshBash('/usr/local/libexec/claude-cage-seat local-vm-leave');
  }
  console.log('PASS 5c: local-vm-active blocks collab cleanly');

  // 6. Resume lost session + unknown ledger guard + manual recovery (--status / --resolve)
  await expectPreLaunchBlock(dummyRemote, { sessionId: testSid, resume: true }, /原会话不存在/);
  await sshBash(`mkdir -p /home/dev/.local/state/claude-cage/collab-sessions && cat > /home/dev/.local/state/claude-cage/collab-sessions/${testSid}.json <<'EOF'
{"sessionId":"${testSid}","project":"${dummyRemote}","state":"unknown","detail":"result_undelivered","turnCount":1}
EOF`);
  await expectPreLaunchBlock(dummyRemote, { sessionId: testSid, resume: true }, /上一轮结果未确认/);
  const statusOut = JSON.parse((await sshBash(`/usr/local/libexec/claude-cage-collab --status ${testSid}`)).stdout);
  assert.equal(statusOut.sessions[0].state, 'unknown');
  assert.equal(statusOut.sessions[0].detail, 'result_undelivered');
  assert.equal(statusOut.sessions[0].transcriptExists, false);
  const badAccept = await sshBash(`/usr/local/libexec/claude-cage-collab --resolve ${testSid} --action accept`, true);
  assert.equal(badAccept.ok, false);
  const resetRes = JSON.parse((await sshBash(`/usr/local/libexec/claude-cage-collab --resolve ${testSid} --action reset`)).stdout);
  assert.equal(resetRes.state, 'failed_before_exec');
  console.log('PASS 6: lost-session, unknown-outcome guard, and manual --status/--resolve verified');

  // 7. OS-level bwrap sandbox isolation check (both RO and RW modes)
  const sandboxOut = await sshBash(`
bwrap --die-with-parent --ro-bind / / --dev /dev --proc /proc --tmpfs /tmp --tmpfs /home/dev \\
  --ro-bind /home/dev/.local /home/dev/.local --bind /home/dev/.claude /home/dev/.claude \\
  --dir /home/dev/win-mount --ro-bind ${dummyRemote} ${dummyRemote} --chdir ${dummyRemote} -- \\
  python3 - <<'PY'
import os
assert open('fictional.txt').read() == 'hello-from-isolated-dummy'
assert not os.path.exists('${siblingRemote}')
assert not os.path.exists('/home/dev/.ssh')
assert not os.path.exists('/home/dev/.config/Claude')
ro_blocked = False
try:
    open('pwn.txt', 'w').write('bad')
except OSError:
    ro_blocked = True
assert ro_blocked, 'mounted project must be read-only inside RO bwrap'
print('RO_SANDBOX_OK')
PY
bwrap --die-with-parent --ro-bind / / --dev /dev --proc /proc --tmpfs /tmp --tmpfs /home/dev \\
  --ro-bind /home/dev/.local /home/dev/.local --bind /home/dev/.claude /home/dev/.claude \\
  --dir /home/dev/win-mount --bind ${dummyRemote} ${dummyRemote} --chdir ${dummyRemote} -- \\
  python3 - <<'PY'
import os
open('rw-check.txt', 'w').write('written-inside-rw-sandbox')
assert open('rw-check.txt').read() == 'written-inside-rw-sandbox'
os.unlink('rw-check.txt')
assert not os.path.exists('${siblingRemote}')
assert not os.path.exists('/home/dev/.ssh')
assert not os.path.exists('/home/dev/.config/Claude')
root_ro = False
try:
    open('/etc/pwn', 'w').write('bad')
except OSError:
    root_ro = True
assert root_ro, 'root filesystem must remain read-only inside RW bwrap'
print('RW_SANDBOX_OK')
PY
`);
  assert.match(sandboxOut.stdout, /RO_SANDBOX_OK/);
  assert.match(sandboxOut.stdout, /RW_SANDBOX_OK/);
  console.log('PASS 7: bwrap RO and RW sandboxes isolate sibling mounts, ~/.ssh, Desktop config, and keep / read-only');
} finally {
  await sshBash(`rm -f /home/dev/.local/state/claude-cage/collab-sessions/${testSid}.json /run/claude-cage/local-vm-active 2>/dev/null || true; sudo -n rm -f /run/claude-cage-network-maintenance 2>/dev/null || true`, true);
  await sshBash(`printf '%s\\n' '${origAllowlist.trim() || '[]'}' | sudo -n tee /etc/claude-cage/collab-projects.json >/dev/null && sudo -n chown root:root /etc/claude-cage/collab-projects.json && sudo -n chmod 0644 /etc/claude-cage/collab-projects.json`, true);
  await sshBash('/usr/local/bin/claude-win-mount.sh unmount >/dev/null 2>&1 || true', true);
  if (tunnelProc) { try { tunnelProc.kill(); } catch {} }
  if (davSrv) { try { davSrv.closeAllConnections?.(); await new Promise(r => davSrv.close(r)); } catch {} }
  fs.rmSync(tmpWin, { recursive: true, force: true });
}

const finalSeat = JSON.parse((await sshBash('/usr/local/libexec/claude-cage-seat status')).stdout);
assert.equal(finalSeat.anyBusy, false, `Expected clean final seat state, got: ${JSON.stringify(finalSeat)}`);
console.log('ALL LIVE VPS CHECKS PASSED AND CLEANED UP');
