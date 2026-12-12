// Shared pure helpers for Claude Code CLI Workbench (browser UI + Node server + unit tests).
// Keep zero Node-only or DOM-only dependencies so both public/index.html and server.mjs can import it directly.

export function stripAnsi(str) {
  return String(str || "")
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "")
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "")
    .replace(/\x1b[@-Z\\-_]/g, "")
    .replace(/\r/g, "");
}

/**
 * Encodes a POSIX cwd the same way Claude Code maps project directories under ~/.claude/projects/<encoded>.
 * Observed on Claude Code 2.1.334:
 *   /home/dev               -> -home-dev
 *   /home/dev/projects/样例  -> -home-dev-projects---
 */
export function encodeClaudeProjectDir(cwd) {
  const clean = String(cwd || "/home/dev").trim().replace(/\/+$/, "") || "/";
  return clean.replace(/[^A-Za-z0-9]/g, "-");
}

/**
 * Classifies Claude Code's interactive TUI terminal tail so the Chat Composer knows:
 *  - whether it is safe to submit a prompt ("ready"),
 *  - whether a Workspace Trust gate is blocking startup ("trust_dialog") and which option is selected,
 *  - whether a tool permission prompt ("permission") or generic modal ("modal_dialog") is blocking,
 *  - whether Claude is actively thinking / executing ("busy"),
 *  - or still starting up ("starting").
 */
export function classifyPtyScreen(recentPlain, opts = {}) {
  const raw = String(recentPlain || "");
  const tail = raw.slice(-1100);
  const compactTail = tail.slice(-500);
  const lines = tail.split("\n").map((l) => l.trim()).filter(Boolean);

  // Already exited because folder wasn't trusted
  if (/Claude Code didn't start because this folder isn't trusted/i.test(compactTail)) {
    return {
      state: "trust_rejected",
      title: "当前目录未被信任，Claude Code 已退出",
      detail: "点击「信任此目录并重启」即可自动信任并恢复会话",
      selectedOption: "no",
      confirmSteps: [],
      denySteps: []
    };
  }

  // 1. Workspace Folder Trust Gate (highest priority — NEVER press blind Enter if "No, exit" is highlighted!)
  const hasTrustPrompt = /Yes,\s*I trust this folder|Do you trust the files in this folder|trust this folder/i.test(tail)
    && /No,\s*exit|Enter to confirm|Esc to cancel|Safety|read,\s*edit,\s*and execute/i.test(tail);
  if (hasTrustPrompt) {
    // Determine whether "> No, exit" or "> Yes, I trust this folder" is currently selected.
    const noSelected = /[>❯]\s*(?:\d+\.\s*)?No,\s*exit/i.test(tail);
    const yesSelected = /[>❯]\s*(?:\d+\.\s*)?Yes,\s*I trust/i.test(tail);
    const noIdx = tail.search(/No,\s*exit/i);
    const yesIdx = tail.search(/Yes,\s*I trust/i);
    const needMoveDown = noSelected || (!yesSelected && noIdx !== -1 && yesIdx !== -1 && noIdx < yesIdx);
    return {
      state: "trust_dialog",
      title: "🔐 Claude Code 请求信任当前工作目录",
      detail: needMoveDown
        ? "终端默认停在「No, exit」，点击信任将自动下移选择「Yes, I trust this folder」并确认"
        : "点击确认以信任此目录并继续",
      selectedOption: needMoveDown ? "no" : "yes",
      confirmSteps: needMoveDown
        ? [{ data: "\x1b[B", delayMs: 0 }, { data: "\r", delayMs: 140 }]
        : [{ data: "\r", delayMs: 0 }],
      denySteps: [{ data: "\x1b", delayMs: 0 }]
    };
  }

  // 2. Tool / Action Permission Prompt
  const permHit = /Do you want to (proceed|run|make|create|edit|execute|allow)|Yes,\s*allow|Allow once|Allow for this session|Yes,\s*and don't ask again|1\.\s*Yes\b/i.test(compactTail);
  if (permHit) {
    const hint = [...lines].reverse().find((l) => /Do you want|Allow|Bash|Edit|Write|Read|Command|Tool/i.test(l))
      || "Claude Code 正在等待工具执行权限确认";
    return {
      state: "permission",
      title: "⚡ " + hint.slice(0, 96),
      detail: "确认后 Claude Code 将立即继续执行",
      selectedOption: "allow",
      confirmSteps: [{ data: "\r", delayMs: 0 }],
      alwaysSteps: [{ data: "2\r", delayMs: 0 }],
      denySteps: [{ data: "\x1b", delayMs: 0 }]
    };
  }

  // 3. Generic Startup / Interactive Modal Dialog (e.g., Autocompact 400k notice, /memory menu, /status, theme picker)
  const modalHit = /Enter to confirm\s*[·•]\s*Esc to (close|cancel)|↑\/↓\s*(?:to\s*)?navigate\s*[·•]\s*Enter to select|←\/→\s*to\s*switch\s*[·•]\s*Esc to close|Autocompact now defaults to/i.test(compactTail);
  if (modalHit) {
    const isEscCloseOnly = /←\/→\s*to\s*switch\s*[·•]\s*Esc to close/i.test(compactTail) && !/Enter to (confirm|select)/i.test(compactTail);
    let title = "📋 Claude Code 正在显示交互弹框";
    if (/Autocompact now defaults/i.test(tail)) title = "📋 Claude Code 弹出自动压缩阈值确认";
    else if (/\bMemory\b|Auto-memory/i.test(tail)) title = "🧠 Claude Code 正在显示 /memory 菜单";
    else if (/Setting sources|Login method|Session ID|Usage credits|System diagnostics/i.test(tail)) title = "ℹ️ Claude Code 正在显示 /status 状态面板";
    else if (/code\.claude\.com\/docs\/en\/overview|for shell mode/i.test(tail)) title = "❓ Claude Code 正在显示 /help 帮助面板";
    return {
      state: "modal_dialog",
      title,
      detail: isEscCloseOnly ? "按「关闭面板 (Esc)」即可返回对话输入" : "点击确认当前选项或按 Esc 关闭弹框返回输入",
      selectedOption: isEscCloseOnly ? "close" : "confirm",
      escCloseOnly: isEscCloseOnly,
      confirmSteps: [{ data: isEscCloseOnly ? "\x1b" : "\r", delayMs: 0 }],
      denySteps: [{ data: "\x1b", delayMs: 0 }]
    };
  }

  // 4. Busy / Streaming / Running tool
  // Claude Code 2.1.x keeps the ❯ prompt visible even while thinking/working, and truncates
  // "esc to interrupt" in narrow split panes — so also detect live elapsed timers like "(16s · still thinking...)".
  const recentActive = opts.msSinceLastOutput == null ? true : opts.msSinceLastOutput < 6000;
  const busyTail = tail.slice(-460);
  const hasInterruptHint = /esc to interrupt/i.test(compactTail);
  const hasActiveThinkingTimer = recentActive && /(\(\d+[ms](?:\s+\d+s)?\s*[·•]|still thinking|thinking with\s+\w+\s+effort)/i.test(busyTail);
  const hasSpinner = recentActive && /[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏✳✢✶✻✽]|Thinking|Working|Running|Reading|Searching|Cooking|Perambulating|Brewing|Transmuting|Considering/i.test(tail.slice(-260));
  if (hasInterruptHint || hasActiveThinkingTimer || (hasSpinner && !/(?:^|\n)\s*❯[\s\xa0]/.test(tail.slice(-140)))) {
    return {
      state: "busy",
      title: "Claude Code 正在虚拟机中思考与执行…",
      detail: "",
      selectedOption: "",
      confirmSteps: [],
      denySteps: [{ data: "\x1b", delayMs: 0 }]
    };
  }

  // 5. Ready at interactive input box (NEVER match bare "Claude Code" banner or "> No, exit"!)
  const readyTail = tail.slice(-360);
  const hasInputPrompt = /(?:^|\n)\s*❯(?:[\s\xa0]|$)/.test(readyTail)
    || /Try\s+"[^"]+"/i.test(readyTail)
    || (/shift\+tab to cycle/i.test(readyTail) && !hasInterruptHint);
  if (hasInputPrompt) {
    return {
      state: "ready",
      title: "就绪",
      detail: "",
      selectedOption: "",
      confirmSteps: [],
      denySteps: []
    };
  }

  return {
    state: "starting",
    title: "正在启动 Claude Code 终端…",
    detail: "",
    selectedOption: "",
    confirmSteps: [],
    denySteps: []
  };
}

/**
 * Builds the PTY delivery plan for a user message sent from the Chat Composer.
 * Uses bracketed paste for normal/multi-line prompts and plain text for single-line slash commands,
 * with a server-side delay before "\r" so SSH packet coalescing cannot merge text + Enter.
 */
function normalizePrompt(input) {
  const text = String(input || "").replace(/\r\n?/g, "\n");
  return text.includes("\t") ? text : text.trimEnd();
}
export function buildPromptDeliveryPlan(input) {
  const text = normalizePrompt(input);
  if (!text.trim()) return null;
  const isSingleLineSlash = /^\/[^\n]+$/.test(text.trim()) && !/[\n\t]/.test(text);
  const payload = isSingleLineSlash ? text.trim() : `\x1b[200~${text}\x1b[201~`;
  // Give Claude Code Ink TUI enough time to commit multi-line or long pastes before sending CR
  const delayMs = isSingleLineSlash ? 180 : (text.includes("\n") || text.length > 300 ? 240 : 180);
  return {
    text,
    payload,
    delayMs,
    submit: "\r",
    isSlash: isSingleLineSlash
  };
}

/**
 * Builds an ordered VPS-side PTY keystroke sequence when the user sends one or more pasted images
 * along with optional text. Each image path is pasted individually in bracketed-paste mode so
 * Claude Code 2.1.x natively converts it into an inline multimodal [Image #N] attachment (and
 * even if kept as a path, Claude can immediately inspect it via Read).
 */
export function buildPromptWithImagesPlan(input, imagePaths = []) {
  const validImgs = (Array.isArray(imagePaths) ? imagePaths : [])
    .map((p) => String(p || "").trim())
    .filter((p) => /^\/home\/dev\/\.claude\/cage-uploads\/[0-9]{8}\/[A-Za-z0-9._-]+\.(?:png|jpe?g|webp|gif)$/i.test(p));
  const rawText = normalizePrompt(input);
  if (validImgs.length === 0) {
    const basic = buildPromptDeliveryPlan(rawText);
    return basic ? { mode: "prompt", ...basic, imagePaths: [] } : null;
  }
  const effectiveText = rawText.trim() ? rawText : "请查看并分析上面附带的图片。";
  const steps = [];
  validImgs.forEach((imgPath, idx) => {
    steps.push({ data: `\x1b[200~${imgPath}\x1b[201~`, delayMs: idx === 0 ? 0 : 220 });
  });
  // Append user prompt text after Claude Code finishes attaching the pasted image path(s)
  steps.push({ data: `\x1b[200~ ${effectiveText}\x1b[201~`, delayMs: 260 });
  steps.push({ data: "\r", delayMs: effectiveText.includes("\n") || effectiveText.length > 300 ? 260 : 200 });
  return {
    mode: "seq",
    text: effectiveText,
    imagePaths: validImgs,
    steps
  };
}

/**
 * Validates that a remote image path stays strictly inside /home/dev/.claude/cage-uploads/.
 */
export function isSafeCageUploadPath(p) {
  const s = String(p || "").trim();
  if (!s || s.includes("..") || s.includes("\0")) return false;
  return /^\/home\/dev\/\.claude\/cage-uploads\/[0-9]{8}\/[A-Za-z0-9._-]+\.(?:png|jpe?g|webp|gif)$/i.test(s);
}

/**
 * Extracts Cage-uploaded image paths from a user transcript message so the chat UI can render
 * inline clickable image thumbnails instead of raw VPS paths.
 */
export function extractCageUploadImagePaths(text) {
  const src = String(text || "");
  const re = /@?(\/home\/dev\/\.claude\/cage-uploads\/[0-9]{8}\/[A-Za-z0-9._-]+\.(?:png|jpe?g|webp|gif))/gi;
  const paths = [];
  const seen = new Set();
  const cleanText = src.replace(re, (_, p) => {
    if (!seen.has(p)) {
      seen.add(p);
      paths.push(p);
    }
    return "";
  }).replace(/[ \t]{2,}/g, " ").trim();
  return { paths, cleanText };
}

/**
 * Parses optional YAML frontmatter from Claude Code auto-memory (*.md) or .claude/rules/*.md files.
 */
export function parseMemoryFrontmatter(content) {
  const src = String(content || "");
  const lines = src ? src.split(/\r?\n/).length : 0;
  const chars = src.length;
  const meta = { name: "", description: "", type: "", paths: "" };
  const m = src.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  if (m) {
    for (const row of m[1].split(/\r?\n/)) {
      const kv = row.match(/^\s*([a-zA-Z0-9_-]+)\s*:\s*(.*)$/);
      if (!kv) continue;
      const k = kv[1].toLowerCase();
      const v = kv[2].trim().replace(/^["']|["']$/g, "");
      if (k in meta) meta[k] = v;
    }
  }
  return {
    meta,
    lines,
    chars,
    overBudget: lines > 200
  };
}

/**
 * Sanitizes a user-provided memory / rule filename into a safe POSIX .md basename.
 */
export function sanitizeMemoryFilename(name, fallback = "note.md") {
  let s = String(name || "").trim();
  if (!s) s = fallback;
  s = s.replace(/[\\/:*?"<>|\x00-\x1f]/g, "-").replace(/\s+/g, "_").replace(/^\.+/, "");
  if (!s) s = fallback;
  if (!s.toLowerCase().endsWith(".md")) s += ".md";
  return s.slice(0, 80);
}

/**
 * Validates that a target path for CLI memory write/delete stays strictly inside allowed directories.
 */
export function isSafeMemoryPath(scope, targetPath, cwd = "") {
  const p = String(targetPath || "").trim();
  if (!p || !p.startsWith("/") || p.includes("..") || p.includes("\0") || !p.endsWith(".md")) return false;
  if (scope === "auto") {
    return /^\/home\/dev\/(?:\.claude|\.claude-accounts\/[a-z0-9][a-z0-9_-]{0,31})\/projects\/[^/]+\/memory\/[^/]+\.md$/.test(p);
  }
  if (scope === "rule") {
    const cleanCwd = String(cwd || "").trim().replace(/\/+$/, "");
    if (!cleanCwd.startsWith("/")) return false;
    const prefix = `${cleanCwd}/.claude/rules/`;
    return p.startsWith(prefix) && !p.slice(prefix.length).includes("/");
  }
  if (scope === "project") {
    const cleanCwd = String(cwd || "").trim().replace(/\/+$/, "");
    return Boolean(cleanCwd.startsWith("/") && (p === `${cleanCwd}/CLAUDE.md` || p === `${cleanCwd}/.claude/CLAUDE.md`));
  }
  if (scope === "project_local") {
    const cleanCwd = String(cwd || "").trim().replace(/\/+$/, "");
    return Boolean(cleanCwd.startsWith("/") && p === `${cleanCwd}/CLAUDE.local.md`);
  }
  if (scope === "global") {
    return /^\/home\/dev\/(?:\.claude|\.claude-accounts\/[a-z0-9][a-z0-9_-]{0,31})\/CLAUDE\.md$/.test(p);
  }
  return false;
}

/**
 * Strips internal Claude Code 2.1.x XML metadata tags from user/transcript messages.
 */
export function stripTranscriptNoise(text) {
  let s = String(text || "").trim();
  if (!s) return "";
  // Unwrap Claude Code bash-mode commands nicely into "!cmd"
  s = s.replace(/<bash-input>([\s\S]*?)<\/bash-input>/gi, (_, cmd) => `!${String(cmd || "").trim()}`);
  const noiseTags = [
    "local-command-caveat",
    "system-reminder",
    "command-message",
    "command-name",
    "command-args",
    "local-command-stdout",
    "local-command-stderr",
    "bash-stdout",
    "bash-stderr",
    "task-notification",
    "ide_opened_file",
    "ide_selection"
  ];
  for (const tag of noiseTags) {
    const re = new RegExp(`<${tag}\\b[^>]*>[\\s\\S]*?<\\/${tag}>`, "gi");
    s = s.replace(re, "");
  }
  return s.trim();
}

export const MEMORY_TEMPLATES = {
  global: `# 全局开发偏好 (CLAUDE.md)

## 回复与沟通
- 默认使用简洁中文回复，代码标识符与命令保持英文。
- 动手修改前先确认关键边界条件，修改后给出可复现的验证结果。

## 工程规范
- 保持改动最小且清晰，避免引入无关重构。
- 新增核心逻辑时补齐单元测试并跑通全部测试。
`,
  project: `# 项目指南 (CLAUDE.md)

## 项目概览
- 项目用途：（在此简述项目目标）
- 核心目录：（列出关键目录与入口文件）

## 常用命令
- 安装依赖：\`npm install\`
- 启动开发：\`npm run dev\`
- 运行测试：\`npm test\`

## 约定与避坑
- （记录该项目特有的架构约束、禁止修改的区域或环境注意事项）
`,
  project_local: `# 个人本地备注 (CLAUDE.local.md)
# 此文件仅用于本机/当前工作区私人偏好，建议保持在 .gitignore 中。

- 当前关注任务：
- 临时调试注意点：
`,
  rule: (title = "代码规范") => `---
paths:
  - "**/*"
---

# ${title}

- （在此写下针对该路径范围生效的模块化规则）
`,
  auto_index: `# Auto-Memory 索引 (MEMORY.md)
# Claude Code 每次启动会自动加载本文件前 200 行，请保持简洁并链接到具体主题文件。

`,
  auto_topic: ({ name = "主题记忆", description = "一句话说明何时加载此记忆", type = "project" } = {}) => `---
name: ${name}
description: ${description}
type: ${type}
---

${type === "feedback"
  ? "规则 / 偏好：\n\n**Why:** （原因与背景）\n**How to apply:** （在什么场景下应用）\n"
  : "核心事实与上下文：\n\n- \n"}`
};
