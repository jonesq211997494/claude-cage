import {randomUUID} from 'node:crypto';
import {hash} from './build-info.mjs';
import fs from "node:fs";
import path from "node:path";
import { spawn, execFile } from "node:child_process";

const EXCLUDE_NAMES = new Set([".git", "node_modules", "__pycache__", "$RECYCLE.BIN", "System Volume Information"]);

const PROTECTED_VPS_PATHS = new Set([
  "/",
  "/home",
  "/home/dev",
  "/home/dev/win-mount",
  "/home/dev/.claude",
  "/home/dev/.ssh",
  "/home/dev/.local",
  "/home/dev/.config",
]);

// Executables/installers that must NEVER be auto-executed on click — reveal in Explorer instead
const DANGEROUS_EXEC_EXTS = new Set([
  ".exe", ".com", ".msi", ".msp", ".scr", ".pif", ".hta", ".cpl", ".reg", ".vbs", ".vbe", ".jse", ".wsf", ".wsh", ".lnk", ".jar",
]);

// Code/script files that could be executed by Windows Script Host / PowerShell / cmd if passed raw to explorer.exe — open safely in editor
const CODE_EDITOR_EXTS = new Set([
  ".js", ".mjs", ".cjs", ".ts", ".tsx", ".jsx", ".py", ".pyw", ".sh", ".bash", ".zsh",
  ".ps1", ".psm1", ".psd1", ".bat", ".cmd", ".json", ".yaml", ".yml", ".toml", ".ini", ".env",
  ".css", ".scss", ".less", ".c", ".cpp", ".cc", ".h", ".hpp", ".rs", ".go", ".java", ".sql", ".xml", ".gitignore",
]);

function normWin(p) {
  const resolved = path.resolve(String(p || ""));
  const trimmed = resolved.replace(/[\\/]+$/, "");
  const canonical = /^[a-zA-Z]:$/.test(trimmed) ? `${trimmed}\\` : trimmed;
  return process.platform === "win32" ? canonical.toLowerCase() : canonical;
}

function isInsideRoot(rootReal, targetReal) {
  const r = normWin(rootReal);
  const t = normWin(targetReal);
  if (t === r) return true;
  const prefix = r.endsWith(path.sep) ? r : `${r}${path.sep}`;
  return t.startsWith(prefix);
}

function looksLikeWindowsPath(p) {
  const s = String(p || "").trim();
  return /^[a-zA-Z]:[\\/]/.test(s) || /^\\\\/.test(s);
}

/**
 * Validates a single new file or folder name (no path separators, traversal, or control chars).
 */
export function validateEntryName(rawName) {
  const name = String(rawName || "").trim();
  if (!name) return { ok: false, error: "名称不能为空" };
  if (name.length > 200) return { ok: false, error: "名称长度不能超过 200 个字符" };
  if (name === "." || name === "..") return { ok: false, error: "名称不能为 . 或 .." };
  if (/[\\/\0<>:"|?*\r\n]/.test(name)) {
    return { ok: false, error: "名称包含非法字符（不能包含 / \\ : * ? \" < > | 或换行）" };
  }
  return { ok: true, name };
}

/**
 * Validates a remote workspace path inside /home/dev (rejects traversal and protected system roots).
 */
export function validateRemoteWorkspacePath(rawPath, { allowRoot = false } = {}) {
  const raw = String(rawPath || "").trim();
  if (!raw || raw.includes("\0") || raw.includes("\r") || raw.includes("\n")) {
    return { ok: false, error: "路径格式无效" };
  }
  if (!raw.startsWith("/")) {
    return { ok: false, error: "仅支持绝对路径（以 / 开头）" };
  }
  const segs = raw.split("/").filter(Boolean);
  if (segs.includes("..") || segs.includes(".")) {
    return { ok: false, error: "路径不允许包含 . 或 .." };
  }
  const normalized = "/" + segs.join("/");
  if (normalized !== "/home/dev" && !normalized.startsWith("/home/dev/")) {
    return { ok: false, error: "出于安全限制，仅允许操作 /home/dev 目录下的文件与文件夹" };
  }
  if (!allowRoot && PROTECTED_VPS_PATHS.has(normalized)) {
    return { ok: false, error: `受保护目录禁止修改或删除：${normalized}` };
  }
  return { ok: true, remotePath: normalized };
}

/**
 * Resolves either a remote `/home/dev/win-mount/<name>[/...]` path OR a direct Windows `E:\...` path
 * to its verified Windows NTFS path strictly within an active live mount root.
 */
export function resolveMountedWindowsPath(inputPath, liveMounts = [], { requireExisting = false, requireWritable = false, allowMountRoot = true } = {}) {
  const raw = String(inputPath || "").trim();
  if (!raw || raw.includes("\0") || raw.includes("\r") || raw.includes("\n")) {
    return { ok: false, isMount: false, error: "路径格式无效" };
  }
  const mounts = Array.isArray(liveMounts) ? liveMounts : [];

  let mount = null;
  let rootReal = "";
  let candidate = "";
  let isMountRoot = false;
  let remoteNorm = "";

  if (looksLikeWindowsPath(raw)) {
    // Canonicalize Windows path (handles 8.3 short names like ADMINI~1) before matching against mount roots
    let candResolved = path.resolve(raw);
    try {
      if (fs.existsSync(candResolved)) {
        candResolved = fs.realpathSync.native ? fs.realpathSync.native(candResolved) : fs.realpathSync(candResolved);
      } else {
        const pDir = path.dirname(candResolved);
        if (fs.existsSync(pDir)) {
          const pReal = fs.realpathSync.native ? fs.realpathSync.native(pDir) : fs.realpathSync(pDir);
          candResolved = path.join(pReal, path.basename(candResolved));
        }
      }
    } catch {}
    const targetCmp = normWin(candResolved);
    let bestLen = -1;
    for (const m of mounts) {
      if (!m || !m.localPath) continue;
      let mRootReal;
      try {
        mRootReal = fs.realpathSync.native ? fs.realpathSync.native(path.resolve(m.localPath)) : fs.realpathSync(path.resolve(m.localPath));
      } catch {
        continue;
      }
      const rCmp = normWin(mRootReal);
      const pref = rCmp.endsWith(path.sep) ? rCmp : `${rCmp}${path.sep}`;
      if (targetCmp === rCmp || targetCmp.startsWith(pref)) {
        if (rCmp.length > bestLen) {
          bestLen = rCmp.length;
          mount = m;
          rootReal = mRootReal;
        }
      }
    }
    if (!mount) {
      return { ok: false, isMount: true, error: `本机目录未在 Cage 挂载白名单中：${raw}` };
    }
    candidate = candResolved;
    const rel = path.relative(rootReal, candidate);
    if (rel.startsWith("..") || path.isAbsolute(rel)) {
      return { ok: false, isMount: true, error: "路径越界：目标不在挂载根目录内" };
    }
    isMountRoot = !rel;
    const relPosix = rel ? rel.split(path.sep).filter(Boolean).join("/") : "";
    remoteNorm = relPosix ? `/home/dev/win-mount/${mount.name}/${relPosix}` : `/home/dev/win-mount/${mount.name}`;
  } else {
    const v = validateRemoteWorkspacePath(raw, { allowRoot: true });
    if (!v.ok) return { ok: false, isMount: false, error: v.error };
    const norm = v.remotePath;
    if (norm === "/home/dev/win-mount") {
      return { ok: false, isMount: true, error: "不能直接修改挂载根目录 /home/dev/win-mount" };
    }
    if (!norm.startsWith("/home/dev/win-mount/")) {
      return { ok: true, isMount: false, remotePath: norm };
    }
    const rest = norm.slice("/home/dev/win-mount/".length);
    const segs = rest.split("/").filter(Boolean);
    if (segs.length === 0) return { ok: false, isMount: true, error: "无效挂载路径" };
    const mountName = segs[0];
    mount = mounts.find((m) => m && m.name === mountName) || null;
    if (!mount || !mount.localPath) {
      return { ok: false, isMount: true, error: `未找到对应的本机直连挂载目录：${mountName}` };
    }
    try {
      rootReal = fs.realpathSync.native ? fs.realpathSync.native(path.resolve(mount.localPath)) : fs.realpathSync(path.resolve(mount.localPath));
    } catch {
      return { ok: false, isMount: true, error: `本机挂载根目录不存在或不可访问：${mount.localPath}` };
    }
    isMountRoot = segs.length === 1;
    candidate = segs.length > 1 ? path.join(rootReal, ...segs.slice(1)) : rootReal;
    remoteNorm = norm;
  }

  if (!allowMountRoot && isMountRoot) {
    return { ok: false, isMount: true, error: `不能直接删除或重命名挂载根目录「${mount.name}」（请在「文件直连与同步」中卸载）` };
  }
  if (requireWritable && mount.readOnly) {
    return { ok: false, isMount: true, error: `目录「${mount.name}」当前为只读挂载，禁止写入、重命名或删除` };
  }
  if (!isInsideRoot(rootReal, candidate)) {
    return { ok: false, isMount: true, error: "路径越界：目标不在挂载根目录内" };
  }

  const exists = fs.existsSync(candidate);
  if (requireExisting && !exists) {
    return { ok: false, isMount: true, error: `目标不存在：${candidate}` };
  }
  if (exists) {
    try {
      const lst = fs.lstatSync(candidate);
      if (lst.isSymbolicLink()) {
        return { ok: false, isMount: true, error: "出于安全策略禁止操作符号链接目标" };
      }
      const real = fs.realpathSync.native ? fs.realpathSync.native(candidate) : fs.realpathSync(candidate);
      if (!isInsideRoot(rootReal, real)) {
        return { ok: false, isMount: true, error: "路径越界：符号链接指向挂载目录之外" };
      }
      return {
        ok: true,
        isMount: true,
        remotePath: remoteNorm,
        localPath: real,
        rootReal,
        mountName: mount.name,
        mountRemoteRoot: `/home/dev/win-mount/${mount.name}`,
        readOnly: Boolean(mount.readOnly),
        exists: true,
        isDir: lst.isDirectory(),
      };
    } catch (err) {
      return { ok: false, isMount: true, error: `无法访问本机目标：${String(err?.message || err)}` };
    }
  } else {
    const parent = path.dirname(candidate);
    if (!fs.existsSync(parent)) {
      return { ok: false, isMount: true, error: `父目录不存在：${parent}` };
    }
    try {
      const parentReal = fs.realpathSync.native ? fs.realpathSync.native(parent) : fs.realpathSync(parent);
      if (!isInsideRoot(rootReal, parentReal)) {
        return { ok: false, isMount: true, error: "父目录越界" };
      }
      return {
        ok: true,
        isMount: true,
        remotePath: remoteNorm,
        localPath: path.join(parentReal, path.basename(candidate)),
        rootReal,
        mountName: mount.name,
        mountRemoteRoot: `/home/dev/win-mount/${mount.name}`,
        readOnly: Boolean(mount.readOnly),
        exists: false,
        isDir: false,
      };
    } catch (err) {
      return { ok: false, isMount: true, error: `无法访问父目录：${String(err?.message || err)}` };
    }
  }
}

export function classifyHostOpenAction(filePath) {
  const ext = path.extname(String(filePath || "")).toLowerCase();
  if (DANGEROUS_EXEC_EXTS.has(ext)) return "reveal-only";
  if (CODE_EDITOR_EXTS.has(ext)) return "editor";
  return "default-app";
}

export function isBlockedDirectOpenFile(filePath) {
  return classifyHostOpenAction(filePath) === "reveal-only";
}

function shellQuote(s) {
  return "'" + String(s).replace(/'/g, "'\\''") + "'";
}

function sendToWindowsRecycleBin(localPath, isDir) {
  return new Promise((resolve) => {
    const escaped = String(localPath).replace(/'/g, "''");
    const method = isDir ? "DeleteDirectory" : "DeleteFile";
    const ps = [
      "$ErrorActionPreference='Stop'",
      "Add-Type -AssemblyName Microsoft.VisualBasic",
      `[Microsoft.VisualBasic.FileIO.FileSystem]::${method}('${escaped}', [Microsoft.VisualBasic.FileIO.UIOption]::OnlyErrorDialogs, [Microsoft.VisualBasic.FileIO.RecycleOption]::SendToRecycleBin)`,
      "Write-Output 'RECYCLED_OK'",
    ].join("; ");
    const encoded = Buffer.from(ps, "utf16le").toString("base64");
    execFile(
      "powershell.exe",
      ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", encoded],
      { timeout: 15000, windowsHide: true },
      (err, stdout, stderr) => {
        const ok = !err && String(stdout || "").includes("RECYCLED_OK");
        resolve({ ok, error: ok ? "" : (String(stderr || err?.message || "移入回收站失败").trim()) });
      }
    );
  });
}

function pickUniqueCopyName(dirPath, baseName) {
  const ext = path.extname(baseName);
  const stem = ext ? baseName.slice(0, -ext.length) : baseName;
  let candidate = `${stem} - 副本${ext}`;
  let idx = 2;
  while (fs.existsSync(path.join(dirPath, candidate)) && idx < 200) {
    candidate = `${stem} - 副本 (${idx})${ext}`;
    idx++;
  }
  return candidate;
}

/**
 * Creates workspace file-management actions backed by direct Windows NTFS for mounted dirs
 * (supporting real Windows paths, Recycle Bin delete, Copy/Move, and native Windows open)
 * and SSH stdin/exec for pure VPS dirs.
 */
export function createWorkspaceFsActions({
  getMounts = () => [],
  sshRun,
  spawnSsh,
  getConnMode = () => "vps",
  useRecycleBin = process.platform === "win32",
} = {}) {
  function refreshMountCacheAsync() {
    if (getConnMode() === "vps" && typeof sshRun === "function") {
      sshRun("/usr/local/bin/claude-win-mount.sh refresh >/dev/null 2>&1 || true", 4000).catch(() => {});
    }
  }

  function sshPipeStdin(remoteCmd, buffer, timeoutMs = 25000) {
    return new Promise((resolve) => {
      if (typeof spawnSsh !== "function") return resolve({ ok: false, error: "SSH 通道不可用" });
      const child = spawnSsh(remoteCmd);
      let stdout = "";
      let stderr = "";
      let done = false;
      const finish = (ok, err = "") => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve({ ok, stdout: stdout.trim(), stderr: stderr.trim(), error: err });
      };
      const timer = setTimeout(() => {
        try { child.kill(); } catch {}
        finish(false, "远端文件写入超时");
      }, timeoutMs);
      child.stdout.on("data", (d) => { stdout += d.toString("utf8"); });
      child.stderr.on("data", (d) => { stderr += d.toString("utf8"); });
      child.on("error", (e) => finish(false, String(e?.message || e)));
      child.on("close", (code) => finish(code === 0, code === 0 ? "" : (stderr.trim() || stdout.trim() || `SSH exit ${code}`)));
      child.stdin.on("error", () => {});
      child.stdin.end(buffer);
    });
  }

  function listMountedDir(inputDir) {
    const res = resolveMountedWindowsPath(inputDir, getMounts(), { requireExisting: true, requireWritable: false, allowMountRoot: true });
    if (!res.ok || !res.isMount) return null;
    if (!res.isDir) {
      return {
        dir: res.remotePath,
        localPath: res.localPath,
        mountName: res.mountName,
        mountLocalRoot: res.rootReal,
        mountRemoteRoot: res.mountRemoteRoot,
        entries: [],
        gitBranch: "",
        gitStatus: [],
        isLocalMount: true,
        readOnly: res.readOnly,
        error: "目标不是文件夹",
      };
    }
    try {
      const dirents = fs.readdirSync(res.localPath, { withFileTypes: true })
        .filter((d) => !EXCLUDE_NAMES.has(d.name))
        .sort((a, b) => (Number(!a.isDirectory()) - Number(!b.isDirectory())) || a.name.toLowerCase().localeCompare(b.name.toLowerCase()));
      const entries = [];
      for (const d of dirents.slice(0, 300)) {
        const isDir = d.isDirectory();
        const childLocal = path.join(res.localPath, d.name);
        let size = 0;
        let mtimeMs = 0;
        try {
          const st = fs.statSync(childLocal);
          size = isDir ? 0 : st.size;
          mtimeMs = Math.round(st.mtimeMs || 0);
        } catch {}
        entries.push({
          name: d.name,
          path: path.posix.join(res.remotePath, d.name),
          localPath: childLocal,
          isDir,
          size,
          mtimeMs,
        });
      }
      return {
        dir: res.remotePath,
        localPath: res.localPath,
        mountName: res.mountName,
        mountLocalRoot: res.rootReal,
        mountRemoteRoot: res.mountRemoteRoot,
        entries,
        gitBranch: "",
        gitStatus: [],
        isLocalMount: true,
        readOnly: res.readOnly,
      };
    } catch (err) {
      return {
        dir: res.remotePath,
        localPath: res.localPath,
        mountName: res.mountName,
        mountLocalRoot: res.rootReal,
        mountRemoteRoot: res.mountRemoteRoot,
        entries: [],
        gitBranch: "",
        gitStatus: [],
        isLocalMount: true,
        readOnly: res.readOnly,
        error: String(err?.message || err),
      };
    }
  }

  function readMountedFile(inputPath, maxBytes = 262144) {
    const res = resolveMountedWindowsPath(inputPath, getMounts(), { requireExisting: true, requireWritable: false, allowMountRoot: false });
    if (!res.ok || !res.isMount) return null;
    if (res.isDir) return { path: res.remotePath, localPath: res.localPath, error: "目标是文件夹", isLocalMount: true, readOnly: res.readOnly };
    try {
      const st = fs.statSync(res.localPath);
      const fd = fs.openSync(res.localPath, "r");
      try {
        const readLen = Math.min(st.size, maxBytes);
        const buf = Buffer.alloc(readLen);
        if (readLen > 0) fs.readSync(fd, buf, 0, readLen, 0);
        return {
          path: res.remotePath,
          localPath: res.localPath,
          size: st.size,
          truncated: st.size > readLen,
          content: buf.toString("utf8"),
          isLocalMount: true,
          readOnly: res.readOnly,
        };
      } finally {
        fs.closeSync(fd);
      }
    } catch (err) {
      return { path: res.remotePath, localPath: res.localPath, error: String(err?.message || err), isLocalMount: true, readOnly: res.readOnly };
    }
  }

  async function mkdir({ dir, name } = {}) {
    const nv = validateEntryName(name);
    if (!nv.ok) return nv;
    const parentM = resolveMountedWindowsPath(dir, getMounts(), { requireExisting: true, requireWritable: true, allowMountRoot: true });
    if (!parentM.ok) return { ok: false, error: parentM.error };

    if (parentM.isMount) {
      const targetRemote = path.posix.join(parentM.remotePath, nv.name);
      const res = resolveMountedWindowsPath(targetRemote, getMounts(), { requireExisting: false, requireWritable: true, allowMountRoot: false });
      if (!res.ok) return { ok: false, error: res.error };
      if (res.exists) return { ok: false, error: `已存在同名文件或文件夹：${nv.name}` };
      try {
        fs.mkdirSync(res.localPath);
        refreshMountCacheAsync();
        return { ok: true, path: targetRemote, localPath: res.localPath };
      } catch (err) {
        return { ok: false, error: `创建文件夹失败：${String(err?.message || err)}` };
      }
    }

    const targetRemote = path.posix.join(parentM.remotePath, nv.name);
    const r = await sshRun(`if [ -e ${shellQuote(targetRemote)} ]; then echo EXISTS; exit 1; fi; mkdir -- ${shellQuote(targetRemote)} && echo OK`, 10000);
    if (!r.ok) return { ok: false, error: r.stdout.includes("EXISTS") ? `已存在同名文件或文件夹：${nv.name}` : (r.stderr || r.stdout || "创建文件夹失败").trim() };
    return { ok: true, path: targetRemote };
  }

  async function writeFile({ targetPath, dir, name, content = "", createOnly = false } = {}) {
    let inputTarget = String(targetPath || "").trim();
    if (!inputTarget) {
      const nv = validateEntryName(name);
      if (!nv.ok) return nv;
      const parentM = resolveMountedWindowsPath(dir, getMounts(), { requireExisting: true, requireWritable: true, allowMountRoot: true });
      if (!parentM.ok) return { ok: false, error: parentM.error };
      inputTarget = path.posix.join(parentM.remotePath, nv.name);
    }
    const buf = Buffer.from(String(content ?? ""), "utf8");
    if (buf.length > 2 * 1024 * 1024) {
      return { ok: false, error: "文本内容超过 2 MB 编辑上限" };
    }

    const res = resolveMountedWindowsPath(inputTarget, getMounts(), { requireExisting: false, requireWritable: true, allowMountRoot: false });
    if (!res.ok) return { ok: false, error: res.error };

    if (res.isMount) {
      if (createOnly && res.exists) return { ok: false, error: "已存在同名文件或文件夹" };
      if (res.exists && res.isDir) return { ok: false, error: "目标是文件夹，不能作为文件写入" };
      try {
        fs.writeFileSync(res.localPath, buf);
        refreshMountCacheAsync();
        return { ok: true, path: res.remotePath, localPath: res.localPath, bytes: buf.length };
      } catch (err) {
        return { ok: false, error: `保存文件失败：${String(err?.message || err)}` };
      }
    }

    const v = validateRemoteWorkspacePath(res.remotePath, { allowRoot: false });
    if (!v.ok) return v;
    const checkExist = createOnly ? `if [ -e ${shellQuote(v.remotePath)} ]; then echo EXISTS >&2; exit 2; fi; ` : `if [ -d ${shellQuote(v.remotePath)} ]; then echo ISDIR >&2; exit 3; fi; `;
    const r = await sshPipeStdin(`${checkExist}cat > ${shellQuote(v.remotePath)} && echo OK`, buf, 20000);
    if (!r.ok) {
      if (r.stderr.includes("EXISTS")) return { ok: false, error: "已存在同名文件或文件夹" };
      if (r.stderr.includes("ISDIR")) return { ok: false, error: "目标是文件夹，不能作为文件写入" };
      return { ok: false, error: r.error || "保存文件失败" };
    }
    return { ok: true, path: v.remotePath, bytes: buf.length };
  }

  async function uploadBuffer({ dir, name, buffer, expectedSha256 } = {}) {
    const nv = validateEntryName(name);
    if (!nv.ok) return nv;
    if (!Buffer.isBuffer(buffer)) return { ok: false, error: "无效上传数据" };
    if (buffer.length > 25 * 1024 * 1024) return { ok: false, error: "单文件大小不能超过 25 MB" };

    const sha256 = hash(buffer);
    if (expectedSha256 !== undefined && expectedSha256 !== sha256) return {ok:false,error:'附件 SHA-256 不匹配，未写入'};
    const uncertain = {ok:false,unknown:true,error:'无法确认落盘摘要，请核对目标文件，未自动重传'};
    const parentM = resolveMountedWindowsPath(dir, getMounts(), { requireExisting: true, requireWritable: true, allowMountRoot: true });
    if (!parentM.ok) return { ok: false, error: parentM.error };
    const targetRemote = path.posix.join(parentM.remotePath, nv.name);

    const success = {ok:true,sha256,path:targetRemote,bytes:buffer.length};
    if (parentM.isMount) {
      const res = resolveMountedWindowsPath(targetRemote, getMounts(), { requireExisting: false, requireWritable: true, allowMountRoot: false });
      if (!res.ok) return { ok: false, error: res.error };
      if (res.exists && res.isDir) return { ok: false, error: `存在同名文件夹：${nv.name}` };
      const tmp = path.join(path.dirname(res.localPath), '.cage-'+randomUUID()+'.tmp');
      let published = false;
      try {
        fs.writeFileSync(tmp, buffer, {flag:'wx',flush:true,mode:0o600});
        if (hash(fs.readFileSync(tmp)) !== sha256) return {ok:false,error:'临时文件校验失败'};
        const check = resolveMountedWindowsPath(targetRemote, getMounts(), {requireExisting:false,requireWritable:true,allowMountRoot:false});
        if (!check.ok || !check.isMount || check.localPath !== res.localPath || (check.exists && !fs.lstatSync(res.localPath).isFile())) return {ok:false,error:'目录、权限或目标已变化'};
        fs.renameSync(tmp,res.localPath); published = true;
        if (hash(fs.readFileSync(res.localPath)) !== sha256) return uncertain;
        refreshMountCacheAsync();
        return {...success,localPath:res.localPath};
      } catch { return published ? uncertain : {ok:false,error:'本机写入失败，请检查权限和文件占用'}; }
      finally { if (!published) { try { fs.unlinkSync(tmp); } catch {} } }
    }
    const dest = shellQuote(targetRemote);
    const verify = 'test -f '+dest+' && test ! -L '+dest+' && sha256sum < '+dest;
    const script = [
      'set -eu', 'umask 077', 'test ! -L '+dest, 'test ! -e '+dest+' || test -f '+dest,
      'tmp=$(mktemp -- '+shellQuote(path.posix.join(parentM.remotePath,'.cage-XXXXXXXXXX'))+')',
      `trap 'rm -f -- "$tmp"' EXIT`, 'cat > "$tmp"', 'sum=$(sha256sum < "$tmp")',
      'test "$sum" = "'+sha256+'  -"', 'mv -fT -- "$tmp" '+dest, verify
    ].join('\n');
    const matches = r => r?.ok === true && r.stdout?.trim() === sha256+'  -';
    try { if (matches(await sshPipeStdin(script,buffer,45000))) return success; } catch {}
    // A lost receipt is not permission to replay the write.
    try { if (matches(await sshRun(verify,8000))) return {...success,rechecked:true}; } catch {}
    return uncertain;
  }

  async function renameEntry({ targetPath, newName } = {}) {
    const nv = validateEntryName(newName);
    if (!nv.ok) return nv;
    const src = resolveMountedWindowsPath(targetPath, getMounts(), { requireExisting: true, requireWritable: true, allowMountRoot: false });
    if (!src.ok) return { ok: false, error: src.error };

    const parentRemote = path.posix.dirname(src.remotePath);
    const destRemote = path.posix.join(parentRemote, nv.name);
    if (destRemote === src.remotePath) return { ok: true, path: destRemote, localPath: src.localPath };

    if (src.isMount) {
      const dst = resolveMountedWindowsPath(destRemote, getMounts(), { requireExisting: false, requireWritable: true, allowMountRoot: false });
      if (!dst.ok) return { ok: false, error: dst.error };
      if (dst.exists && dst.localPath.toLowerCase() !== src.localPath.toLowerCase()) {
        return { ok: false, error: `目标名称已存在：${nv.name}` };
      }
      try {
        fs.renameSync(src.localPath, dst.localPath);
        refreshMountCacheAsync();
        return { ok: true, oldPath: src.remotePath, path: destRemote, localPath: dst.localPath };
      } catch (err) {
        return { ok: false, error: `重命名失败：${String(err?.message || err)}` };
      }
    }

    const v = validateRemoteWorkspacePath(src.remotePath, { allowRoot: false });
    if (!v.ok) return v;
    const r = await sshRun(
      `if [ ! -e ${shellQuote(v.remotePath)} ]; then echo MISSING; exit 1; fi; ` +
      `if [ -e ${shellQuote(destRemote)} ]; then echo EXISTS; exit 2; fi; ` +
      `mv -- ${shellQuote(v.remotePath)} ${shellQuote(destRemote)} && echo OK`,
      10000
    );
    if (!r.ok) {
      if (r.stdout.includes("MISSING")) return { ok: false, error: "源文件或文件夹不存在" };
      if (r.stdout.includes("EXISTS")) return { ok: false, error: `目标名称已存在：${nv.name}` };
      return { ok: false, error: (r.stderr || r.stdout || "重命名失败").trim() };
    }
    return { ok: true, oldPath: v.remotePath, path: destRemote };
  }

  async function copyOrMoveEntry({ sourcePath, destDir, mode = "copy" } = {}) {
    const op = mode === "move" ? "move" : "copy";
    const src = resolveMountedWindowsPath(sourcePath, getMounts(), { requireExisting: true, requireWritable: op === "move", allowMountRoot: false });
    if (!src.ok) return { ok: false, error: src.error };
    const dstDirRes = resolveMountedWindowsPath(destDir, getMounts(), { requireExisting: true, requireWritable: true, allowMountRoot: true });
    if (!dstDirRes.ok) return { ok: false, error: dstDirRes.error };

    if (src.isMount && dstDirRes.isMount) {
      if (!dstDirRes.isDir) return { ok: false, error: "目标路径不是文件夹" };
      if (src.isDir && isInsideRoot(src.localPath, dstDirRes.localPath)) {
        return { ok: false, error: "不能将文件夹复制或移动到其自身或子目录中" };
      }
      const origName = path.basename(src.localPath);
      let destName = origName;
      let destLocal = path.join(dstDirRes.localPath, destName);
      if (fs.existsSync(destLocal)) {
        if (op === "move") {
          if (normWin(destLocal) === normWin(src.localPath)) return { ok: true, path: src.remotePath, localPath: src.localPath, mode: op };
          return { ok: false, error: `目标文件夹中已存在同名项：${destName}` };
        }
        destName = pickUniqueCopyName(dstDirRes.localPath, origName);
        destLocal = path.join(dstDirRes.localPath, destName);
      }
      const destRemote = path.posix.join(dstDirRes.remotePath, destName);
      try {
        if (op === "move") {
          try {
            fs.renameSync(src.localPath, destLocal);
          } catch (err) {
            if (err?.code === "EXDEV") {
              fs.cpSync(src.localPath, destLocal, { recursive: true, force: false, errorOnExist: true });
              fs.rmSync(src.localPath, { recursive: true, force: false });
            } else {
              throw err;
            }
          }
        } else {
          fs.cpSync(src.localPath, destLocal, { recursive: true, force: false, errorOnExist: true });
        }
        refreshMountCacheAsync();
        return { ok: true, path: destRemote, localPath: destLocal, name: destName, mode: op };
      } catch (err) {
        return { ok: false, error: `${op === "move" ? "移动" : "复制"}失败：${String(err?.message || err)}` };
      }
    }

    if (!src.isMount && !dstDirRes.isMount) {
      const sv = validateRemoteWorkspacePath(src.remotePath, { allowRoot: false });
      if (!sv.ok) return sv;
      const base = path.posix.basename(sv.remotePath);
      const destRemote = path.posix.join(dstDirRes.remotePath, base);
      if (op === "move" && destRemote === sv.remotePath) return { ok: true, path: destRemote, mode: op };
      const cmd = op === "move"
        ? `if [ -e ${shellQuote(destRemote)} ]; then echo EXISTS; exit 2; fi; mv -- ${shellQuote(sv.remotePath)} ${shellQuote(destRemote)} && echo OK`
        : `if [ -e ${shellQuote(destRemote)} ]; then echo EXISTS; exit 2; fi; cp -a -- ${shellQuote(sv.remotePath)} ${shellQuote(destRemote)} && echo OK`;
      const r = await sshRun(cmd, 15000);
      if (!r.ok) return { ok: false, error: r.stdout.includes("EXISTS") ? `目标目录已存在同名项：${base}` : (r.stderr || r.stdout || "操作失败").trim() };
      return { ok: true, path: destRemote, name: base, mode: op };
    }

    return { ok: false, error: "暂不支持在本地挂载盘与纯云端目录之间直接粘贴（请用上传或项目同步）" };
  }

  async function deleteEntry({ targetPath, permanent = false } = {}) {
    const src = resolveMountedWindowsPath(targetPath, getMounts(), { requireExisting: true, requireWritable: true, allowMountRoot: false });
    if (!src.ok) return { ok: false, error: src.error };

    if (src.isMount) {
      if (useRecycleBin && !permanent && process.platform === "win32") {
        const rec = await sendToWindowsRecycleBin(src.localPath, src.isDir);
        if (rec.ok) {
          refreshMountCacheAsync();
          return { ok: true, deleted: src.remotePath, localPath: src.localPath, recycled: true };
        }
        return { ok: false, error: `移入回收站失败：${rec.error}` };
      }
      try {
        fs.rmSync(src.localPath, { recursive: true, force: false });
        refreshMountCacheAsync();
        return { ok: true, deleted: src.remotePath, localPath: src.localPath, recycled: false };
      } catch (err) {
        return { ok: false, error: `删除失败：${String(err?.message || err)}` };
      }
    }

    const v = validateRemoteWorkspacePath(src.remotePath, { allowRoot: false });
    if (!v.ok) return v;
    const r = await sshRun(
      `if [ ! -e ${shellQuote(v.remotePath)} ] && [ ! -L ${shellQuote(v.remotePath)} ]; then echo MISSING; exit 1; fi; ` +
      `rm -rf -- ${shellQuote(v.remotePath)} && echo OK`,
      12000
    );
    if (!r.ok) {
      if (r.stdout.includes("MISSING")) return { ok: false, error: "目标已不存在" };
      return { ok: false, error: (r.stderr || r.stdout || "删除失败").trim() };
    }
    return { ok: true, deleted: v.remotePath, recycled: false };
  }

  function openLocalOnHost({ targetPath, reveal = false } = {}) {
    if (process.platform !== "win32") {
      return { ok: false, error: "仅支持在 Windows 宿主机上打开本机文件" };
    }
    const res = resolveMountedWindowsPath(targetPath, getMounts(), { requireExisting: true, requireWritable: false, allowMountRoot: true });
    if (!res.ok) return { ok: false, error: res.error };
    if (!res.isMount) {
      return { ok: false, error: "该文件位于纯云端 VPS 目录，尚未映射到本地 Windows 盘；可点击「下载」保存到本机" };
    }

    if (reveal || res.isDir) {
      try {
        const args = res.isDir ? [res.localPath] : [`/select,${res.localPath}`];
        const child = spawn("explorer.exe", args, { detached: true, stdio: "ignore", windowsHide: false });
        child.unref();
        return { ok: true, localPath: res.localPath, mode: "explorer" };
      } catch (err) {
        return { ok: false, error: `打开资源管理器失败：${String(err?.message || err)}` };
      }
    }

    const action = classifyHostOpenAction(res.localPath);
    if (action === "reveal-only") {
      // Never auto-run .exe/.msi/.vbs; safely reveal in Windows File Explorer instead
      try {
        const child = spawn("explorer.exe", [`/select,${res.localPath}`], { detached: true, stdio: "ignore", windowsHide: false });
        child.unref();
        return { ok: true, localPath: res.localPath, mode: "reveal-safe", message: "出于安全策略，可执行程序已在 Windows 资源管理器中定位" };
      } catch (err) {
        return { ok: false, error: `定位文件失败：${String(err?.message || err)}` };
      }
    }

    if (action === "editor") {
      try {
        const child = spawn("notepad.exe", [res.localPath], { detached: true, stdio: "ignore", windowsHide: false });
        child.unref();
        return { ok: true, localPath: res.localPath, mode: "editor" };
      } catch (err) {
        return { ok: false, error: `调用编辑器打开失败：${String(err?.message || err)}` };
      }
    }

    try {
      // Safely delegates to Windows ShellExecute without cmd.exe metacharacter injection
      const child = spawn("explorer.exe", [res.localPath], { detached: true, stdio: "ignore", windowsHide: false });
      child.unref();
      return { ok: true, localPath: res.localPath, mode: "open" };
    } catch (err) {
      return { ok: false, error: `调用本机默认应用打开失败：${String(err?.message || err)}` };
    }
  }

  return {
    listMountedDir,
    readMountedFile,
    mkdir,
    writeFile,
    uploadBuffer,
    renameEntry,
    copyOrMoveEntry,
    deleteEntry,
    openLocalOnHost,
  };
}
