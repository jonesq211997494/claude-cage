// Upgrade an existing Cage VPS. Importing this module never loads user configuration or opens SSH.
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { buildRemoteScript } from './deploy-vps-plan.mjs';

const targets = [
  '/usr/local/libexec/claude-cage-seat',
  '/usr/local/libexec/claude-cage-collab',
  '/usr/local/libexec/claude-cage-account',
  '/usr/local/bin/claude-cage-desktop.sh',
  '/usr/local/bin/claude-cage-browser.sh',
  '/usr/local/bin/claude-win-mount.sh',
  '/usr/local/bin/claude-env-check.sh',
  '/usr/local/bin/vm-pty-bridge.py',
  '/usr/local/bin/win-run',
  '/usr/local/bin/cage-local-exec-mcp.py',
];

function source(name) {
  const read = file => fs.readFileSync(new URL(file, import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  if (name !== 'vm-pty-bridge.py') return read(name);
  // Decode only the static template used by server.mjs; never evaluate or import the server.
  const literal = read('../../server.mjs').match(/^const PTY_BRIDGE_PY = `([^`]*)`;/m)?.[1];
  if (!literal || literal.includes('${') || literal.replaceAll('\\\\', '').includes('\\')) {
    throw new Error('Unsupported PTY_BRIDGE_PY template');
  }
  return literal.replaceAll('\\\\', '\\');
}

export function componentPayloads() {
  return targets.map(target => {
    const name = path.posix.basename(target);
    const kind = name.endsWith('.sh') ? 'bash' : 'python3';
    const text = source(name);
    if (!text.startsWith(`#!/usr/bin/env ${kind}\n`) || /[\0\r�]/.test(text)) {
      throw new Error(`Invalid source: ${name}`);
    }
    const sha256 = createHash('sha256').update(text).digest('hex');
    return { name, path: target, sha256, kind, data: Buffer.from(text).toString('base64') };
  });
}

export function componentManifest() {
  return componentPayloads().map(({ name, path, sha256 }) => ({ name, path, sha256 }));
}

export function parseMode(args) {
  if (!args.length) return 'check';
  if (args.length === 1) {
    if (['--check', '--diff', '--dry-run'].includes(args[0])) return 'check';
    if (args[0] === '--manifest') return 'manifest';
    if (args[0] === '--apply') return 'apply';
  }
  throw new Error('Usage: deploy-vps.mjs [--check | --diff | --dry-run | --manifest | --apply]');
}

import { isIP } from 'node:net';

export function validHost(host) {
  if (typeof host !== 'string' || !host || host.length > 254 || /[^a-zA-Z0-9.:-]/.test(host)) return false;
  if (isIP(host)) return true;
  const name = host.replace(/\.$/, '');
  return name.length <= 253 && !/^[\d.]+$/.test(name) && name.split('.').every(label =>
    /^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?$/.test(label));
}

function ssh(script) {
  const config = path.join(process.env.LOCALAPPDATA, 'ClaudeCage', 'app-config.json');
  const cfg = JSON.parse(fs.readFileSync(config, 'utf8').replace(/^﻿/, ''));
  const port = Number(cfg.sshPort ?? 22);
  if (cfg.connectionMode !== 'vps' || cfg.vmUser !== 'dev' || !validHost(cfg.vmIp) ||
      !Number.isInteger(port) || port < 1 || port > 65535 ||
      typeof cfg.sshKey !== 'string' || !cfg.sshKey || /[\0\r\n]/.test(cfg.sshKey)) throw new Error('Invalid VPS config');
  const executable = path.join(process.env.SystemRoot, 'System32', 'OpenSSH', 'ssh.exe');
  return spawnSync(executable, [
    '-T', '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes', '-o', 'UpdateHostKeys=no',
    '-o', 'ClearAllForwardings=yes', '-o', 'ForwardAgent=no', '-o', 'IdentitiesOnly=yes',
    '-o', 'ConnectTimeout=10', '-o', 'ServerAliveInterval=10', '-o', 'ServerAliveCountMax=2',
    '-i', cfg.sshKey, '-p', String(port), `dev@${cfg.vmIp}`,
    'exec /usr/bin/env -i HOME=/home/dev USER=dev PATH=/usr/bin:/bin LC_ALL=C.UTF-8 /bin/bash --noprofile --norc -s',
  ], { input: script, encoding: 'utf8', windowsHide: true, stdio: 'pipe', maxBuffer: 65536 });
}

// Never forward SSH diagnostics, login banner, user data, or remote stdout verbatim.
export function parseDiff(files, output) {
  const lines = output.replace(/\r\n/g, '\n').replace(/\n$/, '').split('\n');
  if (lines.length !== files.length) throw new Error('Incomplete check');
  return files.map(({ name, path, sha256 }, i) => {
    const match = lines[i].match(/^(\S+) ([0-9a-f]{64}|missing|unsafe) (ok|permissions|invalid|unknown)$/);
    if (!match || match[1] !== name) throw new Error('Invalid check');
    const [, , digest, validation] = match;
    const remoteSha256 = digest.length === 64 ? digest : null;
    if ((remoteSha256 === null) !== (validation === 'unknown')) throw new Error('Invalid check');
    const status = !remoteSha256 ? digest : validation !== 'ok' ? validation : digest === sha256 ? 'same' : 'changed';
    return { name, path, sha256, remoteSha256, status };
  });
}

function main(args) {
  let mode;
  try { mode = parseMode(args); } catch (err) { console.error(err.message); return 1; }
  if (mode === 'manifest') {
    console.log(JSON.stringify(componentManifest(), null, 2));
    return 0;
  }
  const files = componentPayloads();
  const result = ssh(buildRemoteScript(files, mode));
  if (result.error || !result.stdout) throw new Error('No response');
  if (mode === 'check' && result.status === 0) {
    const diff = parseDiff(files, result.stdout);
    console.log(JSON.stringify(diff, null, 2));
    return diff.some(row => row.status !== 'same') ? 2 : 0;
  }
  const messages = result.stdout.trim().split('\n').filter(line =>
    /^(?:busy-or-unknown|policy-check-failed|invalid-source|rollback-failed|rolled-back|unchanged|updated|backup=\/var\/backups\/claude-cage\.[a-zA-Z0-9]{10})$/.test(line));
  for (const line of messages) console.log(line);
  if (result.status !== 0 || !['updated', 'unchanged'].includes(messages.at(-1))) throw new Error('Upgrade incomplete');
  return 0;
}

if (import.meta.main ?? (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url))) {
  try { process.exitCode = main(process.argv.slice(2)); }
  catch { console.error('Cage VPS operation failed; verify state with --check.'); process.exitCode = 1; }
}
