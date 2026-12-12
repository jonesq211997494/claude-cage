import test from "node:test";
import assert from "node:assert/strict";
import {
  isWindowsPath,
  stripSurroundingQuotes,
  sanitizeMountName,
  planLocalMount,
  resolveRemoteToLocalMeta
} from "../workspace-local.mjs";

test("isWindowsPath and stripSurroundingQuotes handle quoted drive and UNC paths", () => {
  assert.equal(isWindowsPath('"E:\\项目\\样例"'), true);
  assert.equal(isWindowsPath("C:/Users/demo/proj"), true);
  assert.equal(isWindowsPath("\\\\server\\share\\dir"), true);
  assert.equal(isWindowsPath("/home/dev/projects"), false);
  assert.equal(stripSurroundingQuotes("'E:\\foo'"), "E:\\foo");
  assert.equal(sanitizeMountName("my:dir*1"), "my_dir_1");
});

test("planLocalMount reuses exact mount and resolves nested subdirectories without duplicate mounts", () => {
  const existing = [
    { id: "lm_1", name: "样例", localPath: "E:\\项目\\样例", readOnly: false }
  ];

  // Exact match (different casing & trailing slash)
  const exact = planLocalMount('"e:\\项目\\样例\\"', existing);
  assert.equal(exact.ok, true);
  assert.equal(exact.reused, true);
  assert.equal(exact.isSubdir, false);
  assert.equal(exact.remotePath, "/home/dev/win-mount/样例");

  // Subfolder of already-mounted directory
  const sub = planLocalMount("E:\\项目\\样例\\样例报告\\第1章", existing);
  assert.equal(sub.ok, true);
  assert.equal(sub.reused, true);
  assert.equal(sub.isSubdir, true);
  assert.equal(sub.remotePath, "/home/dev/win-mount/样例/样例报告/第1章");
});

test("planLocalMount auto-disambiguates duplicate basenames from different parents", () => {
  const existing = [
    { id: "lm_1", name: "app", localPath: "D:\\work\\app", readOnly: false }
  ];
  const second = planLocalMount("E:\\demo\\app", existing);
  assert.equal(second.ok, true);
  assert.equal(second.reused, false);
  assert.equal(second.mountName, "demo-app");
  assert.equal(second.remotePath, "/home/dev/win-mount/demo-app");

  // Even if demo-app is also taken, falls back to numeric suffix
  const third = planLocalMount("F:\\demo\\app", [
    ...existing,
    { id: "lm_2", name: "demo-app", localPath: "E:\\demo\\app", readOnly: false }
  ]);
  assert.equal(third.ok, true);
  assert.equal(third.mountName, "app_2");
});

test("planLocalMount marks read-only mounts for RW upgrade when writable access is requested", () => {
  const existing = [{ id: "lm_1", name: "docs", localPath: "E:\\docs", readOnly: true }];
  const plan = planLocalMount("E:\\docs", existing, { readOnly: false });
  assert.equal(plan.reused, true);
  assert.equal(plan.upgradeToRw, true);
});

test("resolveRemoteToLocalMeta maps remote win-mount root and subpaths back to Windows paths", () => {
  const mounts = [{ id: "lm_1", name: "样例", localPath: "E:\\项目\\样例", readOnly: false }];
  const root = resolveRemoteToLocalMeta("/home/dev/win-mount/样例", mounts);
  assert.equal(root.isLiveMount, true);
  assert.equal(root.localPath, "E:\\项目\\样例");
  assert.equal(root.readOnly, false);

  const child = resolveRemoteToLocalMeta("/home/dev/win-mount/样例/样例报告", mounts);
  assert.equal(child.localPath, "E:\\项目\\样例\\样例报告");

  assert.equal(resolveRemoteToLocalMeta("/home/dev/projects/foo", mounts), null);
});
