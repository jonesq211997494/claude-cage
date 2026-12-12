// Per-project Windows write lock & active Office document conflict guard
// for Cage-Claude read-write turns.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { PreLaunchFailure } from './acp-server.mjs';

const SKIP_DIRS = new Set(['.git', 'node_modules', '__pycache__', '.venv', 'dist', 'build', 'target']);
const OFFICE_LOCK_RE = /^(?:~\$.*\.(?:docx?|xlsx?|pptx?)|\.~lock\..*#)$/i;

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

export function findActiveOfficeLocks(rootDir, maxDepth = 4) {
  const hits = [];
  function walk(dir, depth) {
    if (depth > maxDepth || hits.length >= 5) return;
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const ent of entries) {
      if (ent.isSymbolicLink()) continue;
      if (ent.isDirectory()) {
        if (!SKIP_DIRS.has(ent.name)) walk(path.join(dir, ent.name), depth + 1);
      } else if (OFFICE_LOCK_RE.test(ent.name)) {
        hits.push(path.relative(rootDir, path.join(dir, ent.name)));
        if (hits.length >= 5) return;
      }
    }
  }
  walk(rootDir, 0);
  return hits;
}

export function acquireProjectWriteLock(lockDir, projectDir, sessionId) {
  const realRoot = fs.realpathSync.native(projectDir);
  const officeLocks = findActiveOfficeLocks(realRoot);
  if (officeLocks.length > 0) {
    throw new PreLaunchFailure(`检测到本机正在打开文档（${officeLocks[0]}），为防写冲突已拒绝远端写入`);
  }

  fs.mkdirSync(lockDir, { recursive: true, mode: 0o700 });
  const hash = createHash('sha256').update(realRoot.toLowerCase()).digest('hex');
  const lockFile = path.join(lockDir, `${hash}.lock`);
  const payload = JSON.stringify({ pid: process.pid, sessionId, project: realRoot, ts: Date.now() });

  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      fs.writeFileSync(lockFile, payload, { flag: 'wx', mode: 0o600 });
      return () => {
        try {
          const cur = JSON.parse(fs.readFileSync(lockFile, 'utf8'));
          if (cur.pid === process.pid) fs.unlinkSync(lockFile);
        } catch {}
      };
    } catch (err) {
      if (err?.code !== 'EEXIST') throw err;
      let existing = null;
      try { existing = JSON.parse(fs.readFileSync(lockFile, 'utf8')); } catch {}
      if (existing && isPidAlive(existing.pid)) {
        throw new PreLaunchFailure('该项目正在被另一个协同任务写入，为防冲突已拒绝并发写操作');
      }
      // Stale lock left by a dead process: remove and retry once
      try { fs.unlinkSync(lockFile); } catch {}
    }
  }
  throw new PreLaunchFailure('无法获取项目写锁，请稍后重试');
}
