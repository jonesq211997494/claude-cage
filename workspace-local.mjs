import fs from "node:fs";
import path from "node:path";

/**
 * Returns true if input looks like a Windows drive or UNC path (e.g. "E:\\foo\\bar", "C:/proj").
 */
export function isWindowsPath(raw) {
  const s = stripSurroundingQuotes(raw);
  return /^[a-zA-Z]:[\\/]/.test(s) || /^\\\\[^\\]+\\[^\\]+/.test(s);
}

export function stripSurroundingQuotes(raw) {
  let s = String(raw || "").trim();
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    s = s.slice(1, -1).trim();
  }
  return s;
}

export function sanitizeMountName(rawName, fallback = "project") {
  const cleaned = String(rawName || "")
    .trim()
    .replace(/[\\/:*?"<>|\x00-\x1f\x7f]/g, "_")
    .replace(/^\.+$/, "")
    .trim();
  return cleaned || fallback;
}

function normWinCompare(p) {
  const resolved = path.win32.resolve(String(p || ""));
  const trimmed = resolved.replace(/[\\/]+$/, "");
  // Keep drive root like "E:\" intact
  const norm = /^[a-zA-Z]:$/.test(trimmed) ? `${trimmed}\\` : trimmed;
  return norm.toLowerCase();
}

/**
 * Given a Windows local directory and existing live mounts, determines whether:
 *  - it matches an existing mount root exactly -> reuse mount root
 *  - it is a subdirectory of an existing mount root -> reuse mount + relative POSIX subpath
 *  - it needs a new mount entry -> generates a collision-free unique mount name
 */
export function planLocalMount(rawLocalPath, existingMounts = [], { preferredName = "", readOnly = false } = {}) {
  const cleaned = stripSurroundingQuotes(rawLocalPath);
  if (!cleaned) return { ok: false, error: "目录路径不能为空" };
  const targetNorm = normWinCompare(cleaned);
  const mounts = Array.isArray(existingMounts) ? existingMounts : [];

  // Prefer the deepest existing mount whose root contains targetNorm
  let bestMatch = null;
  for (const m of mounts) {
    if (!m || !m.localPath || !m.name) continue;
    const rootNorm = normWinCompare(m.localPath);
    if (targetNorm === rootNorm) {
      bestMatch = { mount: m, relSegments: [], rootLen: rootNorm.length };
      break;
    }
    const prefix = rootNorm.endsWith("\\") ? rootNorm : `${rootNorm}\\`;
    if (targetNorm.startsWith(prefix)) {
      const relStr = path.win32.relative(path.win32.resolve(m.localPath), path.win32.resolve(cleaned));
      const relSegments = relStr.split(/[\\/]+/).filter(Boolean);
      if (!relSegments.includes("..") && (!bestMatch || rootNorm.length > bestMatch.rootLen)) {
        bestMatch = { mount: m, relSegments, rootLen: rootNorm.length };
      }
    }
  }

  if (bestMatch) {
    const remotePath = ["/home/dev/win-mount", bestMatch.mount.name, ...bestMatch.relSegments].join("/");
    return {
      ok: true,
      reused: true,
      isSubdir: bestMatch.relSegments.length > 0,
      mount: bestMatch.mount,
      mountName: bestMatch.mount.name,
      localPath: path.win32.resolve(cleaned),
      remotePath,
      readOnly: Boolean(bestMatch.mount.readOnly),
      upgradeToRw: !readOnly && Boolean(bestMatch.mount.readOnly)
    };
  }

  // Generate unique mount name (never fail on same basename across different parent dirs!)
  const resolvedWin = path.win32.resolve(cleaned);
  const baseName = sanitizeMountName(
    preferredName || path.win32.basename(resolvedWin) || resolvedWin.replace(/[^a-zA-Z0-9]/g, "") || "project",
    "project"
  );
  const usedNames = new Set(mounts.map((m) => String(m?.name || "").toLowerCase()));
  let finalName = baseName;
  if (usedNames.has(finalName.toLowerCase())) {
    const parentBase = sanitizeMountName(path.win32.basename(path.win32.dirname(resolvedWin)), "");
    const candidate = parentBase ? `${parentBase}-${baseName}` : `${baseName}_2`;
    if (!usedNames.has(candidate.toLowerCase())) {
      finalName = candidate;
    } else {
      let idx = 2;
      while (usedNames.has(`${baseName}_${idx}`.toLowerCase())) idx += 1;
      finalName = `${baseName}_${idx}`;
    }
  }

  return {
    ok: true,
    reused: false,
    isSubdir: false,
    mount: null,
    mountName: finalName,
    localPath: resolvedWin,
    remotePath: `/home/dev/win-mount/${finalName}`,
    readOnly: Boolean(readOnly),
    upgradeToRw: false
  };
}

/**
 * Given a remote POSIX path under /home/dev/win-mount/<name>[/...], resolves its Windows localPath if mounted.
 */
export function resolveRemoteToLocalMeta(remotePath, liveMounts = []) {
  const clean = String(remotePath || "").trim().replace(/\/+$/, "");
  const prefix = "/home/dev/win-mount/";
  if (!clean.startsWith(prefix)) return null;
  const rest = clean.slice(prefix.length);
  const segs = rest.split("/").filter(Boolean);
  if (segs.length === 0) return null;
  const mountName = segs[0];
  const m = (liveMounts || []).find((x) => x && x.name === mountName);
  if (!m || !m.localPath) return null;
  const localPath = segs.length > 1 ? path.win32.join(m.localPath, ...segs.slice(1)) : m.localPath;
  return {
    isLiveMount: true,
    mountId: m.id || "",
    mountName,
    localPath,
    readOnly: Boolean(m.readOnly)
  };
}

/**
 * Verifies a local directory exists on disk and resolves native realpath on Windows.
 */
export function verifyLocalDirectory(rawLocalPath) {
  const cleaned = stripSurroundingQuotes(rawLocalPath);
  if (!cleaned) return { ok: false, error: "请输入本机文件夹路径" };
  try {
    if (!fs.existsSync(cleaned)) return { ok: false, error: `本机文件夹不存在：${cleaned}` };
    const st = fs.statSync(cleaned);
    if (!st.isDirectory()) return { ok: false, error: `目标路径不是文件夹：${cleaned}` };
    const real = fs.realpathSync.native ? fs.realpathSync.native(cleaned) : path.resolve(cleaned);
    return { ok: true, localPath: real };
  } catch (err) {
    return { ok: false, error: `无法访问本机文件夹：${String(err?.message || err)}` };
  }
}
