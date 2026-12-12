import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { componentManifest, componentPayloads, parseMode, parseDiff, validHost } from '../collab/remote/deploy-vps.mjs';
import { buildRemoteScript, transaction } from '../collab/remote/deploy-vps-plan.mjs';

const files = componentPayloads();
const cwd = fileURLToPath(new URL('../', import.meta.url));
const bash = (input, args = ['-n']) => spawnSync('bash', ['--noprofile', '--norc', ...args], {
  cwd, input, encoding: 'utf8', timeout: 10000, windowsHide: true,
  env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, BASH_ENV: '', ENV: '' },
});

test('accept literal IPv6 as well as DNS and IPv4, never ssh options or malformed literals', () => {
  for (const value of ['::1','::ffff:192.0.2.1','192.0.2.1','srv-1.example.org.']) assert.ok(validHost(value),value);
  for (const value of ['-o','test\n','1.2.3.999','user@host','example:22','a..b','::gg','host name']) assert.ok(!validHost(value),value);
});

const applyPlan = buildRemoteScript(files, 'apply');
function fragment(start, end) {
  const a = applyPlan.indexOf(start), b = applyPlan.indexOf(end,a+1);
  assert.ok(a >= 0 && b > a); return applyPlan.slice(a,b);
}

test('wrapper must have the installed active seat branch, not a commented call', () => {
  const guard = fragment('interactive_guard() {','policy() {');
  const valid = `# === CLAUDE_SINGLE_CLIENT_GUARD ===
claude() {
  [ -r /home/dev/.local/state/claude-cage/active-account.env ] && . /home/dev/.local/state/claude-cage/active-account.env
  if [ -x /usr/local/libexec/claude-cage-seat ]; then
    /usr/local/libexec/claude-cage-seat run-interactive -- /home/dev/.local/bin/claude "$@"
    return $?
  fi
}`;
  const run = s => bash(`${guard}\ninteractive_guard <<'END'\n${s}\nEND\n`,['-s']);
  assert.equal(run(valid).status,0);
  for (const prefix of ['# ', 'echo ']) assert.equal(run(valid.replace('    /usr','    '+prefix+'/usr')).status,1);
});

test('unsearchable directory never implies a missing component', () => {
  const f = fragment('trusted_dir() {','run() {');
  assert.ok(f.includes('-x $dir'));
  const r = bash(`${f}\ntrusted_dir() { return 1; }\ntargets=(blocked/file)\ninspect_file 0\nprintf '%s' "$current"`,['-s']);
  assert.equal(r.stdout,'unsafe');
});

test('rollback vetoes content drift on the published inode before delete or overwrite', () => {
  const funcs=fragment('verify() {','remove_stages() {');
  for (const old of ['missing','old']) {
    const r=bash(`set -eu\n${funcs}\ntargets=(package.json); staged=(not-published-stage); inode=(1:2); hashes=(new); before=(${old})
stat() { printf '1:2'; }
inspect_file() { current=$contents; validation=ok; }
sudo() { printf 'unexpected write'; exit 9; }
contents=new; still_published 0
contents=concurrent; if restore 0; then exit 2; fi; printf veto`,['-s']);
    assert.equal(r.status,0,r.stderr); assert.equal(r.stdout,'veto');
  }
});

test('local manifest has the ten expected normalized payloads and no deployment data', () => {
  const paths = [
    'libexec/claude-cage-seat', 'libexec/claude-cage-collab', 'libexec/claude-cage-account',
    'bin/claude-cage-desktop.sh', 'bin/claude-cage-browser.sh', 'bin/claude-win-mount.sh',
    'bin/claude-env-check.sh', 'bin/vm-pty-bridge.py', 'bin/win-run', 'bin/cage-local-exec-mcp.py',
  ];
  const manifest = componentManifest();
  assert.deepEqual(manifest.map(f => f.path), paths.map(p => `/usr/local/${p}`));
  assert.deepEqual(manifest, componentManifest());
  assert.equal(files.filter(f => f.kind === 'bash').length, 4);
  assert.equal(files.filter(f => f.kind === 'python3').length, 6);
  for (const [i, f] of files.entries()) {
    const bytes = Buffer.from(f.data, 'base64');
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    assert.deepEqual(manifest[i], { name: paths[i].split('/')[1], path: f.path, sha256 });
    assert.equal(f.sha256, sha256);
    assert.equal(bytes.includes(13), false);
    assert.ok(bytes.toString().startsWith(`#!/usr/bin/env ${f.kind}\n`));
  }
});

test('only a standalone --apply selects writes', () => {
  for (const args of [[], ['--diff'], ['--check'], ['--dry-run']]) assert.equal(parseMode(args), 'check');
  assert.equal(parseMode(['--manifest']), 'manifest');
  assert.equal(parseMode(['--apply']), 'apply');
  for (const args of [['--force'], ['--apply', '--diff'], ['--check', '--check'], ['--apply=yes'], ['--manifest', '--apply']]) {
    assert.throws(() => parseMode(args));
  }
});

test('diff separates content, absent, unsafe, syntax and permission changes', () => {
  const results = [`${files[0].sha256} ok`, `${'0'.repeat(64)} ok`, 'missing unknown', 'unsafe unknown',
    `${files[4].sha256} invalid`, `${files[5].sha256} permissions`];
  const subset = files.slice(0, results.length);
  const rows = parseDiff(subset, subset.map((f, i) => `${f.name} ${results[i]}\r\n`).join(''));
  assert.deepEqual(rows.map(r => r.status), ['same', 'changed', 'missing', 'unsafe', 'invalid', 'permissions']);
  assert.equal(rows[2].remoteSha256, null);
  assert.equal(rows[1].remoteSha256, '0'.repeat(64));
  assert.ok(rows.every(r => !('data' in r)));
});

test('diff rejects partial, extra, duplicate, reordered and inconsistent rows', () => {
  const [a, b] = files.map(f => `${f.name} ${f.sha256} ok`);
  for (const input of [a, `${a}\n${b}\n\n`, `${a}\n${a}`, `${b}\n${a}`, `banner\n${a}\n${b}`,
    `${a}\n${b.replace('ok', 'unknown')}`, `${a}\n${files[1].name} missing ok`, `${a}\n${files[1].name} bad ok`]) {
    assert.throws(() => parseDiff(files.slice(0, 2), input));
  }
});

test('default check excludes all mutation, lock and seat paths; apply keeps backups and existing policy', () => {
  const check = buildRemoteScript(files);
  assert.ok(check === buildRemoteScript(files, 'check'));
  assert.ok(!/\b(?:sudo|flock|mktemp|mkdir|touch|tee|mv|rm|chmod|chown|systemctl|service|kill|status)\b|>>|transition\.lock/.test(check));
  assert.ok(check.includes('payload "$i" | syntax "$i"'));
  assert.ok(check.includes('compile(sys.stdin.buffer.read()'));
  const apply = buildRemoteScript(files, 'apply');
  assert.ok(apply.includes('flock -n 9') && apply.includes('mktemp -d /var/backups/'));
  assert.ok(apply.includes('mv -fT -- "${staged[$i]}" "$dst"'));
  assert.ok(!/rm\s+-|rm .*\$backup|dummy|systemctl|pkill|killall|tee .*\.bashrc/.test(apply.replaceAll('rm -- ', 'remove ')));
  assert.throws(() => buildRemoteScript(files, 'force'));
  for (const patch of [{ path: '/tmp/test' }, { data: "'" }, { kind: 'sh' }, { sha256: '00' }]) {
    assert.throws(() => buildRemoteScript([{ ...files[0], ...patch }, ...files.slice(1)], 'apply'));
  }
});

for (const mode of ['check', 'apply']) {
  test(`assembled ${mode} plan preserves Bash expansions and parses without execution`, () => {
    const plan = buildRemoteScript(files, mode);
    // bash -n accepts a literal \${...} too, but it would silently break the array loops.
    assert.ok(!plan.includes('\\${'));
    const common = ['${data[$1]}', '${!targets[@]}', '${kinds[$1]}', '${hashes[$i]}', '${dst%/*}', '${dir:-/}'];
    const specific = mode === 'check' ? ['${targets[$i]##*/}'] :
      ['${changed[@]}', '${staged[$i]}', '${#pending[@]}', '${pending[$j]}', '${dst##*/}'];
    for (const expansion of [...common, ...specific]) assert.ok(plan.includes(expansion), expansion);
    assert.equal(bash(plan).status, 0);
  });
}

for (const f of files.filter(f => f.kind === 'bash')) {
  test(`bash -n: ${f.name}`, () => assert.equal(bash(Buffer.from(f.data, 'base64')).status, 0));
}

test('compile all six Python sources without executing them or writing bytecode', t => {
  // Do not run Windows Store aliases. A real local interpreter may be selected explicitly.
  const python = process.env.CAGE_TEST_PYTHON || (process.platform !== 'win32' && 'python3');
  if (!python) return t.skip('no local Python selected');
  for (const f of files.filter(f => f.kind === 'python3')) {
    const r = spawnSync(python, ['-I', '-B', '-c', 'import sys; compile(sys.stdin.buffer.read(), sys.argv[1], "exec")', f.name],
      { input: Buffer.from(f.data, 'base64'), cwd, windowsHide: true, timeout: 10000 });
    if (r.error?.code === 'ENOENT' && !process.env.CAGE_TEST_PYTHON) return t.skip('python3 not installed');
    assert.equal(r.status, 0, f.name);
  }
});

// Run only the orchestrator with Bash builtins. No remote script, actual disk primitives,
// seat command, service, config, ssh or sudo is part of the simulation.
function simulate(scenario, expected, status = 1) {
  const stub = `
set -euo pipefail
PATH=/nonexistent
scenario=$1
targets=(a b c d)
hashes=(new new new new)
state=(old missing old new)
checks=0
if [[ $scenario == same ]]; then state=(new new new new); fi
prevalidate() { [[ $scenario != invalid ]]; }
policy() { [[ $scenario != policy ]]; }
lock_seat() { [[ $scenario != busy && $scenario != unknown ]]; }
idle() {
  checks=$((checks+1))
  [[ $scenario != late-busy && ! ( $scenario == late-unknown && $checks == 2 ) ]]
}
inspect_file() {
  current=\${state[$1]}; validation=ok
  case $current in missing) validation=unknown ;; esac
  case $scenario in permissions) validation=permissions ;; unsafe) current=unsafe ;; esac
}
make_backup() { printf 'backup ' ; }
stage() { printf 'stage%s ' "$1"; [[ $scenario != stage || $1 != 1 ]]; }
publish() {
  [[ $scenario != publish || $1 != 2 ]]
  pending+=("$1"); state[$1]=new; printf 'write%s ' "$1"
}
verify() { printf 'verify%s ' "$1"; [[ \${state[$1]} == new && ( $scenario == ok || $scenario == late-unknown || $1 != 3 ) ]]; }
restore() {
  printf 'restore%s ' "$1"
  [[ $scenario != rollback || $1 != 1 ]] || return 1
  state[$1]=\${before[$1]}
}
remove_stages() { printf 'cleanup %s' "\${state[*]}"; }
`;
  const r = bash(`${stub}\n${transaction}\nrun\n`, ['-s', '--', scenario]);
  assert.equal(r.status, status, scenario);
  assert.equal(r.stdout.trim().replace(/\s+/g, ' '), expected, scenario);
}

for (const [scenario, expected] of Object.entries({
  invalid: 'invalid-source', policy: 'policy-check-failed', permissions: 'policy-check-failed',
  unsafe: 'policy-check-failed', busy: 'busy-or-unknown', unknown: 'busy-or-unknown',
})) test(`reject ${scenario} before backup`, () => simulate(scenario, expected));

test('unchanged needs no backup or publication', () => simulate('same', 'unchanged', 0));
const staged = 'backup stage0 stage1 stage2 ';
const published = staged + 'write0 write1 write2 verify0 verify1 verify2 verify3 ';
const original = 'cleanup old missing old new';
const restored = 'restore2 restore1 restore0 rolled-back ' + original;
test('stage failure publishes nothing', () => simulate('stage', 'backup stage0 stage1 ' + original));
test('recheck busy before publication', () => simulate('late-busy', staged + 'busy-or-unknown ' + original));
test('partial publication rolls back only published targets in reverse', () =>
  simulate('publish', staged + 'write0 write1 restore1 restore0 rolled-back ' + original));
test('verification failure restores all changes including missing targets', () => simulate('verify', published + restored));
test('final unknown status rolls back', () => simulate('late-unknown', published + 'busy-or-unknown ' + restored));
test('failed recovery is reported and remaining restores still run', () =>
  simulate('rollback', published + 'restore2 restore1 restore0 rollback-failed cleanup old new old new'));
test('successful transaction stages changes only and verifies even unchanged targets', () =>
  simulate('ok', published + 'updated cleanup new new new new', 0));
