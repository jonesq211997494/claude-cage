import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

function xmlEsc(s) {
  return String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function encodeHrefPath(p) {
  return p.split("/").map((seg) => encodeURIComponent(seg)).join("/");
}

function propResponse(href, stat, isDir) {
  const mtime = (stat?.mtime || new Date()).toUTCString();
  const size = isDir ? 0 : (stat?.size || 0);
  const fullHref = isDir && !href.endsWith("/") ? `${href}/` : href;
  return `<D:response>
  <D:href>${xmlEsc(fullHref)}</D:href>
  <D:propstat>
    <D:prop>
      <D:resourcetype>${isDir ? "<D:collection/>" : ""}</D:resourcetype>
      <D:getlastmodified>${xmlEsc(mtime)}</D:getlastmodified>
      ${isDir ? "" : `<D:getcontentlength>${size}</D:getcontentlength>`}
      <D:getetag>"${stat ? `${stat.size}-${Math.floor(stat.mtimeMs)}` : "0"}"</D:getetag>
    </D:prop>
    <D:status>HTTP/1.1 200 OK</D:status>
  </D:propstat>
</D:response>`;
}

function isPathInside(rootReal, targetReal) {
  const norm = (p) => (process.platform === "win32" ? p.toLowerCase() : p);
  const r = norm(rootReal);
  const t = norm(targetReal);
  if (t === r) return true;
  const prefix = r.endsWith(path.sep) ? r : r + path.sep;
  return t.startsWith(prefix);
}

export function resolveMountedPath(mount, relParts) {
  if (!mount || typeof mount.localPath !== "string" || !mount.localPath) return null;
  let rootReal;
  try {
    rootReal = fs.realpathSync.native(path.resolve(mount.localPath));
    if (!fs.statSync(rootReal).isDirectory()) return null;
  } catch {
    return null;
  }

  for (const seg of relParts) {
    if (!seg || seg === "." || seg === ".." || /[\\/\0:]/.test(seg)) return null;
  }

  let cur = rootReal;
  let exists = true;
  for (const seg of relParts) {
    cur = path.join(cur, seg);
    if (!exists) continue;
    let lst;
    try {
      lst = fs.lstatSync(cur);
    } catch (err) {
      if (err && err.code === "ENOENT") {
        exists = false;
        continue;
      }
      return null;
    }
    if (lst.isSymbolicLink()) return null;
    let realCur;
    try {
      realCur = fs.realpathSync.native(cur);
    } catch {
      return null;
    }
    if (!isPathInside(rootReal, realCur)) return null;
  }

  const fullAbs = path.resolve(rootReal, ...relParts);
  if (!isPathInside(rootReal, fullAbs)) return null;
  return { rootReal, fullAbs, exists };
}

export function startWinWebDavServer({ port = 18925, user, pass, getMounts, draining = () => false, onTransfer = () => {} }) {
  const expectedAuth = "Basic " + Buffer.from(`${user}:${pass}`, "utf8").toString("base64");

  function resolveUrlPath(rawPathname) {
    let decoded;
    try { decoded = decodeURIComponent(rawPathname); } catch { return null; }
    if (decoded.includes("\0")) return null;
    const cleaned = decoded.replace(/\\/g, "/").replace(/\/+/g, "/");
    const parts = cleaned.split("/").filter(Boolean);
    if (parts.length === 0) return { isRoot: true, parts: [] };

    const mountName = parts[0];
    const mounts = getMounts();
    const mount = mounts.find((m) => m.name === mountName);
    if (!mount) return null;

    const relParts = parts.slice(1);
    const resolved = resolveMountedPath(mount, relParts);
    if (!resolved) return null;

    return {
      isRoot: false,
      mount,
      relParts,
      rootReal: resolved.rootReal,
      fullAbs: resolved.fullAbs,
      exists: resolved.exists,
      urlBase: "/" + [mountName, ...relParts].map(encodeURIComponent).join("/")
    };
  }

  const srv = http.createServer((req, res) => {
    try {
      if (req.headers.authorization !== expectedAuth) {
        res.writeHead(401, { "WWW-Authenticate": 'Basic realm="ClaudeCageWinMount"' });
        return res.end("Unauthorized");
      }

      const method = (req.method || "GET").toUpperCase();
      if (draining()) {
        res.writeHead(503, { "Retry-After": "5" });
        return res.end("File service busy");
      }
      onTransfer(1);
      res.once('close', () => onTransfer(-1));
      const urlObj = new URL(req.url, `http://127.0.0.1:${srv.address()?.port || port}`);

      if (method === "OPTIONS") {
        res.writeHead(200, {
          "DAV": "1, 2",
          "Allow": "OPTIONS, GET, HEAD, PUT, DELETE, MKCOL, MOVE, COPY, PROPFIND",
          "MS-Author-Via": "DAV",
          "Content-Length": "0"
        });
        return res.end();
      }

      const target = resolveUrlPath(urlObj.pathname);
      if (!target) {
        res.writeHead(404);
        return res.end("Not Found");
      }

      if (method === "PROPFIND") {
        const depth = String(req.headers.depth ?? "1");
        const responses = [];

        if (target.isRoot) {
          responses.push(propResponse("/", { size: 0, mtime: new Date(), mtimeMs: Date.now() }, true));
          if (depth !== "0") {
            for (const m of getMounts()) {
              try {
                const st = fs.statSync(m.localPath);
                responses.push(propResponse("/" + encodeURIComponent(m.name) + "/", st, true));
              } catch {}
            }
          }
        } else {
          if (!target.exists || !fs.existsSync(target.fullAbs)) {
            res.writeHead(404);
            return res.end("Not Found");
          }
          const st = fs.lstatSync(target.fullAbs);
          if (st.isSymbolicLink()) {
            res.writeHead(403);
            return res.end("Forbidden");
          }
          const isDir = st.isDirectory();
          responses.push(propResponse(target.urlBase + (isDir ? "/" : ""), st, isDir));
          if (isDir && depth !== "0") {
            let entries = [];
            try { entries = fs.readdirSync(target.fullAbs, { withFileTypes: true }); } catch {}
            for (const ent of entries) {
              try {
                if (ent.isSymbolicLink()) continue;
                const childAbs = path.join(target.fullAbs, ent.name);
                const clst = fs.lstatSync(childAbs);
                if (clst.isSymbolicLink()) continue;
                const childReal = fs.realpathSync.native(childAbs);
                if (!isPathInside(target.rootReal, childReal)) continue;
                const cDir = clst.isDirectory();
                const childHref = `${target.urlBase}/${encodeURIComponent(ent.name)}${cDir ? "/" : ""}`;
                responses.push(propResponse(childHref, clst, cDir));
              } catch {}
            }
          }
        }

        const xml = `<?xml version="1.0" encoding="utf-8"?>\n<D:multistatus xmlns:D="DAV:">\n${responses.join("\n")}\n</D:multistatus>`;
        const buf = Buffer.from(xml, "utf8");
        res.writeHead(207, { "Content-Type": "application/xml; charset=utf-8", "Content-Length": String(buf.length) });
        return res.end(buf);
      }

      if (method === "GET" || method === "HEAD") {
        if (target.isRoot || !target.exists || !fs.existsSync(target.fullAbs)) {
          res.writeHead(404);
          return res.end("Not Found");
        }
        const st = fs.lstatSync(target.fullAbs);
        if (st.isSymbolicLink()) {
          res.writeHead(403);
          return res.end("Forbidden");
        }
        if (st.isDirectory()) {
          res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
          return res.end(method === "HEAD" ? "" : "Directory");
        }
        const range = req.headers.range;
        if (range) {
          const m = range.match(/bytes=(\d*)-(\d*)/);
          if (m) {
            const start = m[1] ? parseInt(m[1], 10) : 0;
            const end = m[2] ? Math.min(st.size - 1, parseInt(m[2], 10)) : st.size - 1;
            if (start <= end && start < st.size) {
              res.writeHead(206, {
                "Content-Range": `bytes ${start}-${end}/${st.size}`,
                "Accept-Ranges": "bytes",
                "Content-Length": String(end - start + 1),
                "Last-Modified": st.mtime.toUTCString(),
                "Content-Type": "application/octet-stream"
              });
              if (method === "HEAD") return res.end();
              return fs.createReadStream(target.fullAbs, { start, end }).pipe(res);
            }
          }
        }
        res.writeHead(200, {
          "Accept-Ranges": "bytes",
          "Content-Length": String(st.size),
          "Last-Modified": st.mtime.toUTCString(),
          "Content-Type": "application/octet-stream"
        });
        if (method === "HEAD") return res.end();
        return fs.createReadStream(target.fullAbs).pipe(res);
      }

      if (method === "PUT") {
        if (target.isRoot || target.mount.readOnly) {
          res.writeHead(403);
          return res.end("Forbidden");
        }
        const dirAbs = path.dirname(target.fullAbs);
        fs.mkdirSync(dirAbs, { recursive: true });
        if (!isPathInside(target.rootReal, fs.realpathSync.native(dirAbs))) {
          res.writeHead(403);
          return res.end("Forbidden");
        }
        // Atomic write via sibling temp file so interrupted uploads never corrupt/truncate Windows files
        const tmpFile = path.join(dirAbs, `.cage-dav-${process.pid}-${crypto.randomBytes(6).toString("hex")}.tmp`);
        const ws = fs.createWriteStream(tmpFile, { flags: 'wx' });
        onTransfer(1);
        ws.once('close', () => onTransfer(-1));
        let aborted = false;
        const cleanupTmp = () => { try { if (fs.existsSync(tmpFile)) fs.unlinkSync(tmpFile); } catch {} };
        req.on("aborted", () => {
          aborted = true;
          ws.destroy();
          cleanupTmp();
        });
        req.pipe(ws);
        ws.on("finish", () => {
          if (aborted) { cleanupTmp(); return; }
          try {
            fs.renameSync(tmpFile, target.fullAbs);
            if (!res.headersSent) { res.writeHead(201); res.end(); }
          } catch (e) {
            cleanupTmp();
            if (!res.headersSent) { res.writeHead(500); res.end("Commit Failed"); }
          }
        });
        ws.on("error", () => {
          cleanupTmp();
          if (!res.headersSent) { res.writeHead(500); res.end("Write Failed"); }
        });
        return;
      }

      if (method === "MKCOL") {
        if (target.isRoot || target.mount.readOnly) {
          res.writeHead(403);
          return res.end("Forbidden");
        }
        if (fs.existsSync(target.fullAbs)) {
          res.writeHead(405);
          return res.end("Already Exists");
        }
        fs.mkdirSync(target.fullAbs, { recursive: true });
        res.writeHead(201);
        return res.end();
      }

      if (method === "DELETE") {
        if (target.isRoot || target.relParts.length === 0 || target.mount.readOnly) {
          res.writeHead(403);
          return res.end("Forbidden");
        }
        if (!target.exists || !fs.existsSync(target.fullAbs)) {
          res.writeHead(404);
          return res.end("Not Found");
        }
        if (fs.lstatSync(target.fullAbs).isSymbolicLink()) {
          res.writeHead(403);
          return res.end("Forbidden");
        }
        fs.rmSync(target.fullAbs, { recursive: true, force: true });
        res.writeHead(204);
        return res.end();
      }

      if (method === "MOVE" || method === "COPY") {
        if (target.isRoot || target.mount.readOnly) {
          res.writeHead(403);
          return res.end("Forbidden");
        }
        if (!target.exists || !fs.existsSync(target.fullAbs)) {
          res.writeHead(404);
          return res.end("Not Found");
        }
        const destHdr = req.headers.destination;
        if (!destHdr) { res.writeHead(400); return res.end("Missing Destination"); }
        let destPath;
        try { destPath = new URL(destHdr).pathname; } catch { destPath = destHdr; }
        const destTarget = resolveUrlPath(destPath);
        if (!destTarget || destTarget.isRoot || destTarget.mount.readOnly) {
          res.writeHead(403);
          return res.end("Invalid Destination");
        }
        fs.mkdirSync(path.dirname(destTarget.fullAbs), { recursive: true });
        if (!isPathInside(destTarget.rootReal, fs.realpathSync.native(path.dirname(destTarget.fullAbs)))) {
          res.writeHead(403);
          return res.end("Invalid Destination");
        }
        if (method === "MOVE") {
          fs.renameSync(target.fullAbs, destTarget.fullAbs);
        } else {
          fs.cpSync(target.fullAbs, destTarget.fullAbs, { recursive: true, force: true, dereference: false });
        }
        res.writeHead(201);
        return res.end();
      }

      res.writeHead(405);
      res.end("Method Not Allowed");
    } catch (err) {
      res.writeHead(500);
      res.end(String(err?.message || err));
    }
  });

  srv.listen(port, "127.0.0.1");
  return srv;
}
