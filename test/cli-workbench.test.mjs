import test from "node:test";
import assert from "node:assert/strict";
import {
  stripAnsi,
  encodeClaudeProjectDir,
  classifyPtyScreen,
  buildPromptDeliveryPlan,
  buildPromptWithImagesPlan,
  isSafeCageUploadPath,
  extractCageUploadImagePaths,
  parseMemoryFrontmatter,
  sanitizeMemoryFilename,
  isSafeMemoryPath,
  stripTranscriptNoise
} from "../public/cli-helpers.mjs";

test("classifyPtyScreen detects folder trust dialog with 'No, exit' focused and moves down before Enter", () => {
  const screenshotText = `
Claude Code'll be able to read, edit, and execute files here
Security guide

> No, exit
  Yes, I trust this folder

Enter to confirm · Esc to cancel
`;
  const res = classifyPtyScreen(screenshotText);
  assert.equal(res.state, "trust_dialog");
  assert.equal(res.selectedOption, "no");
  assert.deepEqual(res.confirmSteps, [
    { data: "\x1b[B", delayMs: 0 },
    { data: "\r", delayMs: 140 }
  ]);
});

test("classifyPtyScreen detects folder trust dialog when 'Yes, I trust this folder' is already focused", () => {
  const txt = `
Do you trust the files in this folder?
❯ Yes, I trust this folder
  No, exit
Enter to confirm · Esc to cancel
`;
  const res = classifyPtyScreen(txt);
  assert.equal(res.state, "trust_dialog");
  assert.equal(res.selectedOption, "yes");
  assert.deepEqual(res.confirmSteps, [{ data: "\r", delayMs: 0 }]);
});

test("classifyPtyScreen detects exited untrusted folder message", () => {
  const txt = `
> No, exit
  Yes, I trust this folder
Claude Code didn't start because this folder isn't trusted.
Run claude again and choose Yes, or run it in another folder.
`;
  const res = classifyPtyScreen(txt);
  assert.equal(res.state, "trust_rejected");
});

test("classifyPtyScreen never falsely treats Claude startup banner or autocompact modal as ready", () => {
  assert.equal(classifyPtyScreen("Claude Code v2.1.334\nLoading session...").state, "starting");
  const modal = `
Autocompact now defaults to 400k tokens
❯ Apply (all models)
  Apply (Sonnet 5.5 only)
  Keep 1M
Enter to confirm · Esc to close
`;
  assert.equal(classifyPtyScreen(modal).state, "modal_dialog");
});

test("classifyPtyScreen distinguishes busy ('esc to interrupt') from genuine ready prompt", () => {
  const busy = `
⏵⏵ auto mode on (shift+tab to cycle) · esc to interrupt · ← for agents
✽ Perambulating…
`;
  assert.equal(classifyPtyScreen(busy, { msSinceLastOutput: 200 }).state, "busy");

  const busyNarrow = `
+ Transmuting... (16s · still thinking with max effort)
────────────────────────────────────────
❯\u00a0
────────────────────────────────────────
⏵⏵ accept edits on (shift+tab to cycle)
`;
  assert.equal(classifyPtyScreen(busyNarrow, { msSinceLastOutput: 500 }).state, "busy");

  const ready = `
◐ medium · /effort
────────────────────────────────────────
❯\u00a0Try "how do I log an error?"
────────────────────────────────────────
⏵⏵ auto mode on (shift+tab to cycle) · ← for agents
`;
  assert.equal(classifyPtyScreen(ready, { msSinceLastOutput: 500 }).state, "ready");
});

test("classifyPtyScreen detects tool permission confirmation prompts", () => {
  const perm = `
Bash command
  rm -rf ./dist
Do you want to proceed?
1. Yes
2. Yes, and don't ask again for rm commands
Esc to cancel
`;
  const res = classifyPtyScreen(perm);
  assert.equal(res.state, "permission");
  assert.deepEqual(res.confirmSteps, [{ data: "\r", delayMs: 0 }]);
});

test("buildPromptDeliveryPlan wraps regular/multiline text in bracketed paste and leaves slash commands plain", () => {
  assert.equal(buildPromptDeliveryPlan("   \n  "), null);

  const slash = buildPromptDeliveryPlan("/memory");
  assert.equal(slash.isSlash, true);
  assert.equal(slash.payload, "/memory");
  assert.equal(slash.submit, "\r");
  assert.ok(slash.delayMs >= 180);

  const multi = buildPromptDeliveryPlan("第一行\r\n第二行");
  assert.equal(multi.isSlash, false);
  assert.equal(multi.payload, "\x1b[200~第一行\n第二行\x1b[201~");
  assert.equal(multi.submit, "\r");
  assert.ok(multi.delayMs >= 200);
});

test("encodeClaudeProjectDir matches Claude Code 2.1.334 project directory encoding", () => {
  assert.equal(encodeClaudeProjectDir("/home/dev"), "-home-dev");
  assert.equal(encodeClaudeProjectDir("/home/dev/projects/样例"), "-home-dev-projects---");
  assert.equal(encodeClaudeProjectDir("/home/dev/win-mount/样例/"), "-home-dev-win-mount---");
});

test("parseMemoryFrontmatter parses YAML metadata and 200-line MEMORY.md budget", () => {
  const md = `---
name: 测试约定
description: 修改后端后必须先跑单测
type: feedback
---

先运行 node --test 再部署。
`;
  const parsed = parseMemoryFrontmatter(md);
  assert.equal(parsed.meta.name, "测试约定");
  assert.equal(parsed.meta.type, "feedback");
  assert.equal(parsed.overBudget, false);

  const big = Array.from({ length: 201 }, (_, i) => `- item ${i}`).join("\n");
  assert.equal(parseMemoryFrontmatter(big).overBudget, true);
  const exact = Array.from({ length: 200 }, (_, i) => `- item ${i}`).join("\n");
  assert.equal(parseMemoryFrontmatter(exact).overBudget, false);
});

test("isSafeMemoryPath and sanitizeMemoryFilename block path traversal and invalid paths", () => {
  assert.equal(sanitizeMemoryFilename("my rule/test"), "my_rule-test.md");
  assert.equal(sanitizeMemoryFilename("MEMORY.md"), "MEMORY.md");
  assert.equal(isSafeMemoryPath("auto", "/home/dev/.claude/projects/-home-dev/memory/MEMORY.md"), true);
  assert.equal(isSafeMemoryPath("auto", "/home/dev/.claude-accounts/work/projects/-home-dev/memory/notes.md"), true);
  assert.equal(isSafeMemoryPath("auto", "/home/dev/.claude/projects/-home-dev/memory/../.credentials.json"), false);
  assert.equal(isSafeMemoryPath("auto", "/etc/passwd.md"), false);
  assert.equal(isSafeMemoryPath("rule", "/home/dev/projects/app/.claude/rules/style.md", "/home/dev/projects/app"), true);
  assert.equal(isSafeMemoryPath("rule", "/home/dev/projects/app/.claude/rules/sub/a.md", "/home/dev/projects/app"), false);
  assert.equal(isSafeMemoryPath("rule", "/home/dev/projects/other/.claude/rules/style.md", "/home/dev/projects/app"), false);
  assert.equal(isSafeMemoryPath("project_local", "/home/dev/projects/app/CLAUDE.local.md", "/home/dev/projects/app"), true);
  assert.equal(isSafeMemoryPath("global", "/home/dev/.claude/CLAUDE.md"), true);
});

test("stripTranscriptNoise strips Claude Code 2.1.x internal XML wrappers while keeping user text", () => {
  assert.equal(stripTranscriptNoise("<command-name>/memory</command-name><command-args></command-args>"), "");
  assert.equal(stripTranscriptNoise("<bash-input>git status</bash-input><bash-stdout>clean</bash-stdout>"), "!git status");
  assert.equal(stripTranscriptNoise("<local-command-caveat>hidden</local-command-caveat>\n\n帮我看下代码"), "帮我看下代码");
  assert.equal(stripAnsi("\x1b[32mOK\x1b[0m\r\n"), "OK\n");
});

test("classifyPtyScreen labels /status overlay cleanly as escCloseOnly without garbled ANSI text", () => {
  const statusOverlay = "Login method: Claude Pro account\nSetting sources: User settings\n←/→ to switch · Esc to close";
  const res = classifyPtyScreen(statusOverlay);
  assert.equal(res.state, "modal_dialog");
  assert.equal(res.escCloseOnly, true);
  assert.match(res.title, /\/status/);
});

test("buildPromptWithImagesPlan builds ordered bracketed-paste steps and blocks unsafe paths", () => {
  const img1 = "/home/dev/.claude/cage-uploads/20261207/paste-165500-a1b2c3.png";
  const img2 = "/home/dev/.claude/cage-uploads/20261207/shot-165501-d4e5f6.jpg";
  assert.equal(isSafeCageUploadPath(img1), true);
  assert.equal(isSafeCageUploadPath("/home/dev/.claude/cage-uploads/20261207/../../.credentials.json"), false);
  assert.equal(isSafeCageUploadPath("/etc/passwd.png"), false);

  const plan = buildPromptWithImagesPlan("对比这两张图", [img1, "/etc/evil.png", img2]);
  assert.equal(plan.mode, "seq");
  assert.deepEqual(plan.imagePaths, [img1, img2]);
  assert.equal(plan.steps.length, 4);
  assert.equal(plan.steps[0].data, `\x1b[200~${img1}\x1b[201~`);
  assert.equal(plan.steps[1].data, `\x1b[200~${img2}\x1b[201~`);
  assert.equal(plan.steps[2].data, "\x1b[200~ 对比这两张图\x1b[201~");
  assert.equal(plan.steps[3].data, "\r");

  // Image-only message fills clean default instruction
  const imgOnly = buildPromptWithImagesPlan("   ", [img1]);
  assert.equal(imgOnly.mode, "seq");
  assert.match(imgOnly.text, /图片/);
});

test("extractCageUploadImagePaths extracts uploaded image paths and cleans text", () => {
  const p = "/home/dev/.claude/cage-uploads/20261207/paste-165500-a1b2c3.png";
  const out = extractCageUploadImagePaths(`${p} 帮我看看这个报错`);
  assert.deepEqual(out.paths, [p]);
  assert.equal(out.cleanText, "帮我看看这个报错");
});
