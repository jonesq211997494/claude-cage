import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { resolveMountedPath, startWinWebDavServer } from "../win-webdav.mjs";

test('WebDAV drain refuses new transfers without touching files', async t => {
  let draining = false, active = 0, seen = 0;
  const srv = startWinWebDavServer({ port:0, user:'u', pass:'p', getMounts:()=>[],
    draining:()=>draining, onTransfer:delta=>{active+=delta;seen=Math.max(seen,active);} });
  await new Promise(resolve=>srv.once('listening',resolve));
  t.after(()=>new Promise(resolve=>srv.close(resolve)));
  const call = method=>fetch(`http://127.0.0.1:${srv.address().port}/`,{method,headers:{Authorization:'Basic '+Buffer.from('u:p').toString('base64')}});
  assert.equal((await call('OPTIONS')).status,200);
  draining=true;
  assert.equal((await call('PUT')).status,503);
  assert.equal(active,0);assert.equal(seen,1);
});

test("win-webdav blocks NTFS junctions, symlinks, traversal and ADS outside mount root", async (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "cage-webdav-test-"));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));

  const allowed = path.join(base, "allowed");
  const secret = path.join(base, "secret");
  fs.mkdirSync(allowed);
  fs.mkdirSync(secret);
  fs.writeFileSync(path.join(allowed, "ok.txt"), "inside");
  fs.writeFileSync(path.join(secret, "private.txt"), "outside-secret");

  const junction = path.join(allowed, "escape-link");
  fs.symlinkSync(secret, junction, process.platform === "win32" ? "junction" : "dir");

  const mount = { name: "proj", localPath: allowed, readOnly: false };
  assert.ok(resolveMountedPath(mount, ["ok.txt"]));
  assert.equal(resolveMountedPath(mount, ["..", "secret", "private.txt"]), null);
  assert.equal(resolveMountedPath(mount, ["escape-link"]), null);
  assert.equal(resolveMountedPath(mount, ["escape-link", "private.txt"]), null);
  assert.equal(resolveMountedPath(mount, ["escape-link", "new-file.txt"]), null);
  assert.equal(resolveMountedPath(mount, ["ok.txt:ads"]), null);

  const srv = startWinWebDavServer({
    port: 0,
    user: "u",
    pass: "p",
    getMounts: () => [mount]
  });
  await new Promise((resolve) => srv.once("listening", resolve));
  t.after(() => new Promise((resolve) => srv.close(resolve)));

  const port = srv.address().port;
  const auth = "Basic " + Buffer.from("u:p").toString("base64");
  const req = (method, p, body) => fetch(`http://127.0.0.1:${port}${p}`, {
    method,
    headers: { Authorization: auth, Depth: "1" },
    body
  });

  const okRes = await req("GET", "/proj/ok.txt");
  assert.equal(okRes.status, 200);
  assert.equal(await okRes.text(), "inside");

  const escGet = await req("GET", "/proj/escape-link/private.txt");
  assert.equal(escGet.status, 404);

  const escPut = await req("PUT", "/proj/escape-link/pwn.txt", "bad");
  assert.equal(escPut.status, 404);
  assert.equal(fs.existsSync(path.join(secret, "pwn.txt")), false);

  const propRes = await req("PROPFIND", "/proj/");
  assert.equal(propRes.status, 207);
  const xml = await propRes.text();
  assert.match(xml, /ok\.txt/);
  assert.doesNotMatch(xml, /escape-link/);
});
