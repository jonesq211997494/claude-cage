import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  validateEntryName,
  validateRemoteWorkspacePath,
  resolveMountedWindowsPath,
  classifyHostOpenAction,
  isBlockedDirectOpenFile,
  createWorkspaceFsActions,
} from "../workspace-fs.mjs";

test("validateEntryName and validateRemoteWorkspacePath enforce strict workspace safety", () => {
  assert.equal(validateEntryName("notes-2026.md").ok, true);
  assert.equal(validateEntryName("实验结果 01").ok, true);
  assert.equal(validateEntryName("").ok, false);
  assert.equal(validateEntryName("..").ok, false);
  assert.equal(validateEntryName("a/b").ok, false);
  assert.equal(validateEntryName("a\\b").ok, false);
  assert.equal(validateEntryName("bad:name").ok, false);

  assert.equal(validateRemoteWorkspacePath("/home/dev/win-mount/test2/sim").ok, true);
  assert.equal(validateRemoteWorkspacePath("/home/dev/projects/a.py").ok, true);
  assert.equal(validateRemoteWorkspacePath("/etc/passwd").ok, false);
  assert.equal(validateRemoteWorkspacePath("/home/dev/../etc").ok, false);
  assert.equal(validateRemoteWorkspacePath("/home/dev", { allowRoot: false }).ok, false);
  assert.equal(validateRemoteWorkspacePath("/home/dev", { allowRoot: true }).ok, true);
  assert.equal(validateRemoteWorkspacePath("/home/dev/.ssh").ok, false);
  assert.equal(validateRemoteWorkspacePath("/home/dev/win-mount").ok, false);

  assert.equal(classifyHostOpenAction("run.exe"), "reveal-only");
  assert.equal(classifyHostOpenAction("installer.msi"), "reveal-only");
  assert.equal(classifyHostOpenAction("app.py"), "editor");
  assert.equal(classifyHostOpenAction("index.js"), "editor");
  assert.equal(classifyHostOpenAction("preview.html"), "default-app");
  assert.equal(classifyHostOpenAction("diagram.svg"), "default-app");
  assert.equal(classifyHostOpenAction("paper.pdf"), "default-app");
  assert.equal(isBlockedDirectOpenFile("run.exe"), true);
  assert.equal(isBlockedDirectOpenFile("preview.html"), false);
});

test("createWorkspaceFsActions performs mkdir, write, upload, list, read, rename, delete and honors readOnly on mounted dirs", async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "cage-wfs-test-"));
  const rwDir = path.join(base, "proj-rw");
  const roDir = path.join(base, "proj-ro");
  fs.mkdirSync(rwDir, { recursive: true });
  fs.mkdirSync(roDir, { recursive: true });
  const mounts = [
    { id: "m1", name: "proj-rw", localPath: rwDir, readOnly: false },
    { id: "m2", name: "proj-ro", localPath: roDir, readOnly: true },
  ];

  const wfs = createWorkspaceFsActions({
    getMounts: () => mounts,
    getConnMode: () => "vmware", // skip remote SSH refresh in unit test
    useRecycleBin: false, // keep user's real Recycle Bin clean during automated tests
  });

  try {
    // 1. Read-only mount rejects writes
    const roMk = await wfs.mkdir({ dir: "/home/dev/win-mount/proj-ro", name: "sub" });
    assert.equal(roMk.ok, false);

    // 2. Rejects deleting or renaming the mount root itself
    assert.equal((await wfs.deleteEntry({ targetPath: "/home/dev/win-mount/proj-rw" })).ok, false);
    assert.equal((await wfs.renameEntry({ targetPath: "/home/dev/win-mount/proj-rw", newName: "other" })).ok, false);

    // 3. Create subfolder, file, and upload binary
    const mk = await wfs.mkdir({ dir: "/home/dev/win-mount/proj-rw", name: "实验目录" });
    assert.equal(mk.ok, true);
    assert.equal(mk.path, "/home/dev/win-mount/proj-rw/实验目录");

    const wf = await wfs.writeFile({
      dir: "/home/dev/win-mount/proj-rw/实验目录",
      name: "hello.html",
      content: "<h1>你好</h1>",
      createOnly: true,
    });
    assert.equal(wf.ok, true);

    // createOnly rejects overwrite
    const wfDup = await wfs.writeFile({
      dir: "/home/dev/win-mount/proj-rw/实验目录",
      name: "hello.html",
      content: "dup",
      createOnly: true,
    });
    assert.equal(wfDup.ok, false);

    // Save edit
    const wfEdit = await wfs.writeFile({
      targetPath: "/home/dev/win-mount/proj-rw/实验目录/hello.html",
      content: "<h1>更新成功</h1>",
    });
    assert.equal(wfEdit.ok, true);

    // Upload buffer
    const up = await wfs.uploadBuffer({
      dir: "/home/dev/win-mount/proj-rw/实验目录",
      name: "data.bin",
      buffer: Buffer.from([0x89, 0x50, 0x4e, 0x47]),
    });
    assert.equal(up.ok, true);
    assert.equal(up.bytes, 4);

    // List & Read directly from NTFS
    const listed = wfs.listMountedDir("/home/dev/win-mount/proj-rw/实验目录");
    assert.equal(listed.isLocalMount, true);
    assert.deepEqual(listed.entries.map((e) => e.name), ["data.bin", "hello.html"]);

    const rd = wfs.readMountedFile("/home/dev/win-mount/proj-rw/实验目录/hello.html");
    assert.equal(rd.content, "<h1>更新成功</h1>");

    // Rename file (conflict check + valid rename)
    const rnBad = await wfs.renameEntry({
      targetPath: "/home/dev/win-mount/proj-rw/实验目录/hello.html",
      newName: "data.bin",
    });
    assert.equal(rnBad.ok, false);

    const rnOk = await wfs.renameEntry({
      targetPath: path.join(rwDir, "实验目录", "hello.html"), // accepts direct Windows path!
      newName: "preview.html",
    });
    assert.equal(rnOk.ok, true);
    assert.equal(rnOk.path, "/home/dev/win-mount/proj-rw/实验目录/preview.html");

    // Copy in same folder generates Windows-style " - 副本" name
    const cpSame = await wfs.copyOrMoveEntry({
      sourcePath: path.join(rwDir, "实验目录", "preview.html"),
      destDir: path.join(rwDir, "实验目录"),
      mode: "copy",
    });
    assert.equal(cpSame.ok, true);
    assert.equal(cpSame.name, "preview - 副本.html");

    // Create subfolder and move copied file into it; reject moving folder into itself
    assert.equal((await wfs.mkdir({ dir: path.join(rwDir, "实验目录"), name: "子目录" })).ok, true);
    const mvSub = await wfs.copyOrMoveEntry({
      sourcePath: cpSame.localPath,
      destDir: path.join(rwDir, "实验目录", "子目录"),
      mode: "move",
    });
    assert.equal(mvSub.ok, true);
    assert.equal(fs.existsSync(path.join(rwDir, "实验目录", "子目录", "preview - 副本.html")), true);

    const selfNest = await wfs.copyOrMoveEntry({
      sourcePath: path.join(rwDir, "实验目录"),
      destDir: path.join(rwDir, "实验目录", "子目录"),
      mode: "move",
    });
    assert.equal(selfNest.ok, false);

    // Delete recursive folder (permanent: true in unit test)
    const del = await wfs.deleteEntry({ targetPath: "/home/dev/win-mount/proj-rw/实验目录", permanent: true });
    assert.equal(del.ok, true);
    assert.equal(fs.existsSync(path.join(rwDir, "实验目录")), false);

    // Path traversal check on resolveMountedWindowsPath (both VPS & Windows paths)
    assert.equal(resolveMountedWindowsPath("/home/dev/win-mount/proj-rw/../outside", mounts).ok, false);
    assert.equal(resolveMountedWindowsPath(path.join(base, "outside"), mounts).ok, false);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});
