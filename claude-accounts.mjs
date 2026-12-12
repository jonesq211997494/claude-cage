import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import { writeAccountStatusSnapshot } from "./collab/cage-auth-probe.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const HELPER_SOURCE_PATH = path.join(__dirname, "collab", "remote", "claude-cage-account");
const HELPER_VERSION_MARKER = "CLAUDE_CAGE_ACCOUNT_VERSION=2";
const ROOT_HELPER_PATH = "/usr/local/libexec/claude-cage-account";
const USER_HELPER_PATH = "/home/dev/.local/bin/claude-cage-account";

export const ACTIVE_ENV_FILE = "/home/dev/.local/state/claude-cage/active-account.env";
export const ACTIVE_ENV_SOURCE_CMD = `[ -r ${ACTIVE_ENV_FILE} ] && . ${ACTIVE_ENV_FILE}`;

const SAFE_ID_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const ANSI_RE = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-Z\\-_]/g;
const OAUTH_URL_RE = /https:\/\/(?:claude\.ai|console\.anthropic\.com|platform\.claude\.com)\/[^\s"'<>)\]]+/g;
const CODE_PROMPT_RE = /paste\s+code|enter\s+(?:the\s+)?(?:auth|verification|authorization)?\s*code|if\s+prompted\s*>/i;

const ACTIVE_LOGIN_STATES = new Set(["starting", "waiting", "submitting"]);

function isAuthorizationUrl(value) {
  if (typeof value !== "string" || value.length > 16384 || /[\s\\\x00-\x1f\x7f]/.test(value)) return false;
  try {
    const url = new URL(value);
    return ["https://claude.ai", "https://console.anthropic.com", "https://platform.claude.com"].includes(url.origin)
      && !url.username && !url.password && /^\/oauth\/authorize\/?$/.test(url.pathname) && !!url.search;
  } catch { return false; }
}

export function shellQuote(s) {
  return "'" + String(s).replace(/'/g, "'\\''") + "'";
}

export function stripAnsi(text) {
  return String(text || "").replace(ANSI_RE, "");
}

export function extractOAuthUrls(text) {
  const clean = stripAnsi(text);
  const found = [];
  const seen = new Set();
  for (const m of clean.matchAll(OAUTH_URL_RE)) {
    const u = m[0].replace(/[.,;:]+$/, "");
    if (u && !seen.has(u)) {
      seen.add(u);
      found.push(u);
    }
  }
  return found;
}

export function detectCodePrompt(text) {
  return CODE_PROMPT_RE.test(stripAnsi(text));
}

export function validateAccountId(id, { allowDefault = true } = {}) {
  if (typeof id !== "string") return false;
  if (id === "default") return allowDefault;
  return SAFE_ID_RE.test(id);
}

function parseHelperJson(stdout, fallbackErr = "远端账号服务返回异常") {
  const lines = String(stdout || "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i--) {
    try {
      const obj = JSON.parse(lines[i]);
      if (obj && typeof obj === "object") return obj;
    } catch {}
  }
  return { ok: false, error: fallbackErr };
}

export function createAccountManager({
  sshRun,
  spawnSsh,
  isVmRunning = async () => true,
  onStateChanged = () => {},
  snapshotDir = "",
  helperSourcePath = HELPER_SOURCE_PATH,
} = {}) {
  let ensuredHelperPath = null;
  let activeLogin = null;
  let draining = null;
  let connection = 0;
  let writing = false;

  function persistSnapshot(res) {
    if (snapshotDir && res && res.ok !== false && Array.isArray(res.accounts)) {
      writeAccountStatusSnapshot(snapshotDir, res);
    }
  }

  function resetEnsured() {
    ensuredHelperPath = null;
    connection++;
    cleanupAll();
    activeLogin = null;
  }

  async function ensureHelper(epoch = connection) {
    const assertCurrent = () => { if (epoch !== connection) throw new Error("连接已变化，请刷新"); };
    assertCurrent();
    if (ensuredHelperPath) return ensuredHelperPath;
    const chk = await sshRun(
      `if [ -x ${ROOT_HELPER_PATH} ] && grep -q ${shellQuote(HELPER_VERSION_MARKER)} ${ROOT_HELPER_PATH}; then echo ROOT;` +
      ` elif [ -x ${USER_HELPER_PATH} ] && grep -q ${shellQuote(HELPER_VERSION_MARKER)} ${USER_HELPER_PATH}; then echo USER;` +
      ` else echo MISS; fi`,
      8000
    );
    assertCurrent();
    const out = (chk.stdout || "").trim();
    if (chk.ok && out === "ROOT") {
      ensuredHelperPath = ROOT_HELPER_PATH;
      return ensuredHelperPath;
    }
    if (chk.ok && out === "USER") {
      ensuredHelperPath = USER_HELPER_PATH;
      return ensuredHelperPath;
    }
    if (!fs.existsSync(helperSourcePath)) {
      throw new Error("缺少 claude-cage-account 脚本文件");
    }
    const src = fs.readFileSync(helperSourcePath, "utf8").replace(/\r\n/g, "\n");
    const b64 = Buffer.from(src, "utf8").toString("base64");
    const installRoot = await sshRun(
      `sudo -n mkdir -p /usr/local/libexec && printf '%s' ${shellQuote(b64)} | base64 -d | sudo -n tee ${ROOT_HELPER_PATH} >/dev/null && sudo -n chown root:root ${ROOT_HELPER_PATH} && sudo -n chmod 0755 ${ROOT_HELPER_PATH} && echo ROOT_OK`,
      14000
    );
    assertCurrent();
    if (installRoot.ok && installRoot.stdout.includes("ROOT_OK")) {
      ensuredHelperPath = ROOT_HELPER_PATH;
      return ensuredHelperPath;
    }
    const installUser = await sshRun(
      `mkdir -p /home/dev/.local/bin && printf '%s' ${shellQuote(b64)} | base64 -d > ${USER_HELPER_PATH} && chmod 0755 ${USER_HELPER_PATH} && echo USER_OK`,
      12000
    );
    assertCurrent();
    if (installUser.ok && installUser.stdout.includes("USER_OK")) {
      ensuredHelperPath = USER_HELPER_PATH;
      return ensuredHelperPath;
    }
    throw new Error((installRoot.stderr || installUser.stderr || "安装远端账号管理脚本失败").trim());
  }

  async function runHelper(args, timeoutMs = 20000) {
    const epoch = connection;
    if (!(await isVmRunning())) {
      return { ok: false, offline: true, error: "主机未就绪，请先启动或检查连接" };
    }
    const bin = await ensureHelper(epoch);
    if (epoch !== connection) throw new Error("连接已变化，请刷新");
    const cmd = [bin, ...args.map(shellQuote)].join(" ");
    const r = await sshRun(cmd, timeoutMs);
    if (epoch !== connection) throw new Error("连接已变化，请刷新");
    const parsed = parseHelperJson(r.stdout, (r.stderr || r.stdout || "远端账号命令执行失败").trim());
    if (!r.ok && parsed.ok !== false) {
      return { ok: false, error: (r.stderr || r.stdout || "远端账号命令执行失败").trim() };
    }
    return parsed;
  }

  async function runHelperWithStdin(args, stdinObj, timeoutMs = 20000) {
    const epoch = connection;
    if (!(await isVmRunning())) {
      return { ok: false, offline: true, error: "主机未就绪，请先启动或检查连接" };
    }
    const bin = await ensureHelper(epoch);
    if (epoch !== connection) throw new Error("连接已变化，请刷新");
    const cmd = [bin, ...args.map(shellQuote)].join(" ");
    return new Promise((resolve) => {
      const child = spawnSsh(cmd);
      let stdout = "";
      let stderr = "";
      let done = false;
      const timer = setTimeout(() => {
        if (done) return;
        done = true;
        try { child.kill(); } catch {}
        resolve({ ok: false, error: "账号配置写入超时" });
      }, timeoutMs);
      child.stdout.on("data", (d) => { stdout += d.toString("utf8"); });
      child.stderr.on("data", (d) => { stderr += d.toString("utf8"); });
      child.on("error", (err) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve({ ok: false, error: err?.message || "SSH 执行失败" });
      });
      child.on("close", (code) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        if (epoch !== connection) return resolve({ ok: false, error: "连接已变化，请刷新核对账号配置" });
        const parsed = parseHelperJson(stdout, (stderr || stdout || `远端退出码 ${code}`).trim());
        resolve(parsed);
      });
      try {
        child.stdin.end(JSON.stringify(stdinObj || {}) + "\n");
      } catch {
        try { child.stdin.end(); } catch {}
      }
    });
  }

  // The remote PTY expires after 600 s. Do not expose or accept a stale link
  // while an interrupted SSH stream is still waiting for the exit event.
  function linkExpired(l) {
    return l.status === "waiting" && Date.now() >= l.startedAt + 600_000;
  }

  function snapshotLogin(l = activeLogin) {
    if (!l) {
      return { active: false, status: "idle" };
    }
    const error = l.error || (linkExpired(l) ? "本次授权链接已过期，请取消后重新登录" : "");
    return {
      active: ACTIVE_LOGIN_STATES.has(l.status),
      sessionId: l.sessionId,
      accountId: l.accountId,
      method: l.method,
      email: l.email,
      status: l.status,
      stage: l.stage,
      preflightOk: l.preflightOk,
      preflightDetail: l.preflightDetail,
      oauthUrl: l.status === "waiting" && l.preflightOk === true && !error ? l.oauthUrl : "",
      linkRevision: l.linkRevision,
      codePromptDetected: l.codePromptDetected,
      logs: l.logs.slice(-60),
      error,
      exitCode: l.exitCode,
      startedAt: l.startedAt,
      finishedAt: l.finishedAt,
    };
  }

  function pushLoginLog(session, text) {
    const clean = stripAnsi(text).replace(/\r/g, "\n");
    for (const raw of clean.split("\n")) {
      const line = raw.trim();
      if (!line) continue;
      if (session.logs.length > 0 && session.logs[session.logs.length - 1] === line) continue;
      session.logs.push(line.slice(0, 400));
      if (session.logs.length > 80) session.logs.shift();
    }
  }

  function isBusy() {
    return writing || !!draining || ACTIVE_LOGIN_STATES.has(activeLogin?.status);
  }

  // Reject rather than queue: a queued operation could outlive the confirmation.
  function exclusive(fn) {
    return async (options) => {
      if (isBusy()) return { ok: false, code: "SEAT_BUSY", error: "账号操作或授权尚未结束，请稍后重试" };
      writing = true;
      try { return await fn(options); } finally { writing = false; }
    };
  }

  async function getStatus() {
    const data = await runHelper(["status"], 22000);
    persistSnapshot(data);
    return { ...data, login: snapshotLogin() };
  }

  async function addAccount({ name, id = "", note = "", inheritPrefs = true, activate = false } = {}) {
    const cleanName = String(name || "").trim();
    if (!cleanName) return { ok: false, error: "账号名称不能为空" };
    const cleanId = String(id || "").trim().toLowerCase();
    if (cleanId && !validateAccountId(cleanId, { allowDefault: false })) {
      return { ok: false, error: "账号 ID 仅支持小写字母、数字、连字符和下划线（最多 32 位，不能为 default）" };
    }
    const args = ["add", "--name", cleanName];
    if (cleanId) args.push("--id", cleanId);
    if (note) args.push("--note", String(note).trim().slice(0, 200));
    if (inheritPrefs) args.push("--inherit-prefs");
    if (activate) args.push("--activate");
    const res = await runHelper(args, 22000);
    if (res.ok) { persistSnapshot(res); onStateChanged(); }
    return { ...res, login: snapshotLogin() };
  }

  async function updateAccount({ id, name, note } = {}) {
    const cleanId = String(id || "").trim();
    if (!validateAccountId(cleanId, { allowDefault: true })) {
      return { ok: false, error: "无效账号 ID" };
    }
    const args = ["update", "--id", cleanId];
    if (typeof name === "string") args.push("--name", name.trim());
    if (typeof note === "string") args.push("--note", note.trim());
    const res = await runHelper(args, 20000);
    if (res.ok) { persistSnapshot(res); onStateChanged(); }
    return { ...res, login: snapshotLogin() };
  }

  async function switchAccount({ id } = {}) {
    const cleanId = String(id || "").trim();
    if (!validateAccountId(cleanId, { allowDefault: true })) {
      return { ok: false, error: "无效账号 ID" };
    }
    const res = await runHelper(["switch", "--id", cleanId], 20000);
    if (res.ok) { persistSnapshot(res); onStateChanged(); }
    return { ...res, login: snapshotLogin() };
  }

  async function logoutAccount({ id } = {}) {
    const cleanId = String(id || "").trim();
    if (!validateAccountId(cleanId, { allowDefault: true })) {
      return { ok: false, error: "无效账号 ID" };
    }
    const res = await runHelper(["logout", "--id", cleanId], 22000);
    if (res.ok) { persistSnapshot(res); onStateChanged(); }
    return { ...res, login: snapshotLogin() };
  }

  async function removeAccount({ id, purgeFiles = false } = {}) {
    const cleanId = String(id || "").trim();
    if (!validateAccountId(cleanId, { allowDefault: false })) {
      return { ok: false, error: "默认主号不可删除或账号 ID 无效" };
    }
    const args = ["remove", "--id", cleanId];
    if (purgeFiles) args.push("--purge-files");
    const res = await runHelper(args, 20000);
    if (res.ok) { persistSnapshot(res); onStateChanged(); }
    return { ...res, login: snapshotLogin() };
  }

  async function setAccountEnv({
    id,
    apiKey,
    clearApiKey = false,
    baseUrl,
    authToken,
    clearAuthToken = false,
    defaultModel,
    clearAll = false,
  } = {}) {
    const cleanId = String(id || "").trim();
    if (!validateAccountId(cleanId, { allowDefault: true })) {
      return { ok: false, error: "无效账号 ID" };
    }
    const payload = { clearAll: Boolean(clearAll), clearApiKey: Boolean(clearApiKey), clearAuthToken: Boolean(clearAuthToken) };
    if (typeof apiKey === "string" && apiKey.trim()) payload.apiKey = apiKey.trim();
    if (typeof authToken === "string" && authToken.trim()) payload.authToken = authToken.trim();
    if (baseUrl !== undefined) payload.baseUrl = String(baseUrl || "").trim();
    if (defaultModel !== undefined) payload.defaultModel = String(defaultModel || "").trim();
    const res = await runHelperWithStdin(["set-env", "--id", cleanId], payload, 20000);
    if (res.ok) { persistSnapshot(res); onStateChanged(); }
    return { ...res, login: snapshotLogin() };
  }

  async function setSharedHistory({ enabled = true } = {}) {
    const res = await runHelper(["set-shared-history", "--enabled", enabled ? "true" : "false"], 22000);
    if (res.ok) { persistSnapshot(res); onStateChanged(); }
    return { ...res, login: snapshotLogin() };
  }

  async function startLogin({ id = "default", method = "claudeai", email = "" } = {}) {
    const cleanId = String(id || "default").trim();
    if (!validateAccountId(cleanId, { allowDefault: true })) {
      return { ok: false, error: "无效账号 ID" };
    }
    const cleanMethod = ["claudeai", "console", "sso"].includes(method) ? method : "claudeai";
    const cleanEmail = String(email || "").trim().slice(0, 160);

    if (isBusy()) {
      return {
        ok: false,
        error: "已有正在进行的登录流程，请先完成或点击「取消登录」",
        login: snapshotLogin(),
      };
    }

    const epoch = connection;
    const args = ["login-pty", "--id", cleanId, "--method", cleanMethod];
    if (cleanEmail) args.push("--email", cleanEmail);

    const session = {
      sessionId: `login_${Date.now()}_${crypto.randomBytes(16).toString("hex")}`,
      accountId: cleanId,
      method: cleanMethod,
      email: cleanEmail,
      status: "starting",
      stage: "preflight",
      preflightOk: null,
      preflightDetail: "",
      oauthUrl: "",
      linkRevision: 0,
      codePromptDetected: false,
      logs: ["正在通过 SSH 发起轨道 1 安全登录…"],
      error: "",
      exitCode: null,
      startedAt: Date.now(),
      finishedAt: null,
      stdoutBuf: "",
      cancelRequested: false,
      child: null,
    };
    activeLogin = session;

    // Reserve the slot before the first await, including host and helper checks.
    const current = () => activeLogin === session && !session.finishedAt && epoch === connection;
    const result = () => ({
      ok: !["failed", "cancelled"].includes(session.status),
      error: session.error,
      login: snapshotLogin(session),
    });
    let child;
    try {
      const online = await isVmRunning();
      if (!current()) return result();
      if (!online) throw new Error("主机未就绪，无法启动登录");
      const bin = await ensureHelper(epoch);
      if (!current()) return result();
      child = spawnSsh([bin, ...args.map(shellQuote)].join(" "));
    } catch {
      if (current()) {
        session.status = "failed";
        session.finishedAt = Date.now();
        session.error = "无法启动登录，请检查主机和账号助手状态";
      }
      return result();
    }
    session.child = child;

    let readyResolve;
    const readyPromise = new Promise((r) => { readyResolve = r; });
    const notifyReady = () => {
      if (readyResolve) {
        const fn = readyResolve;
        readyResolve = null;
        fn();
      }
    };
    const initialWaitTimer = setTimeout(notifyReady, 4500);
    session.notifyReady = () => { clearTimeout(initialWaitTimer); notifyReady(); };

    const finalize = (code, fallbackErr = "") => {
      clearTimeout(initialWaitTimer);
      if (session.finishedAt) {
        notifyReady();
        return;
      }
      session.finishedAt = Date.now();
      session.exitCode = code;
      session.oauthUrl = "";
      session.stdoutBuf = "";
      session.child = null;
      if (session.cancelRequested || code === 130) {
        session.status = "cancelled";
        if (!session.error) session.error = "已取消登录";
      } else if (code === 0 && session.preflightOk === true && !session.error) {
        session.status = "succeeded";
        session.stage = "done";
        session.error = "";
        pushLoginLog(session, "✓ Claude 账号授权成功！凭据已安全保存在云端 VPS。");
        onStateChanged();
        if (snapshotDir) getStatus().catch(() => {});
      } else {
        session.status = "failed";
        if (!session.error) session.error = fallbackErr || `登录未完成（退出码 ${code ?? "未知"}）`;
      }
      notifyReady();
    };

    const handleEvent = (ev) => {
      if (!current() || !ev || typeof ev !== "object") return;
      if (ev.t === "exit") {
        finalize(typeof ev.code === "number" ? ev.code : 1);
        return;
      }
      // Never keep PTY output: it can echo the submitted code, even split across chunks.
      if (session.status === "submitting") {
        if (ev.t === "error") session.error = "授权验证未完成，请刷新账号状态";
        return;
      }
      if (ev.t === "stage") {
        session.stage = String(ev.stage || session.stage);
      } else if (ev.t === "preflight" && session.preflightOk === null) {
        session.preflightOk = ev.ok === true;
        session.preflightDetail = String(ev.detail || "").slice(0, 400);
        if (session.preflightOk) session.stage = "oauth";
        else session.error = session.preflightDetail || "登录前置校验失败";
      } else if (ev.t === "url" && isAuthorizationUrl(ev.url) && !session.error) {
        if (session.oauthUrl !== ev.url) {
          session.oauthUrl = ev.url;
          session.linkRevision++;
        }
        session.status = "waiting";
        session.stage = "oauth";
        notifyReady();
      } else if (ev.t === "out" && detectCodePrompt(ev.text)) {
        session.codePromptDetected = true;
      } else if (ev.t === "error") {
        session.error ||= "登录未完成，请检查账号和主机状态";
        session.oauthUrl = "";
      }
    };

    child.stdout.on("data", (chunk) => {
      if (!current()) return;
      session.stdoutBuf += chunk.toString("utf8");
      let nl;
      while ((nl = session.stdoutBuf.indexOf("\n")) !== -1) {
        const line = session.stdoutBuf.slice(0, nl).trim();
        session.stdoutBuf = session.stdoutBuf.slice(nl + 1);
        let event;
        try { event = JSON.parse(line); } catch { continue; }
        handleEvent(event);
      }
    });
    child.stderr.on("data", () => {});
    child.stdin.on?.("error", () => {
      if (!current()) return;
      session.error = "授权输入结果未知，请等待登录进程结束后刷新";
      session.oauthUrl = "";
      notifyReady();
    });
    child.on("error", () => finalize(1, "无法启动 SSH 登录进程"));
    child.on("close", (code) => {
      if (draining === child) draining = null;
      finalize(typeof code === "number" ? code : 1);
    });

    await readyPromise;
    return result();
  }

  function matchesLogin(ref) {
    // The HTTP adapter always supplies both keys. Legacy in-process callers may omit them.
    return !("sessionId" in ref || "accountId" in ref || "linkRevision" in ref) ||
      (ref.sessionId === activeLogin?.sessionId && ref.accountId === activeLogin?.accountId &&
        (!("linkRevision" in ref) || ref.linkRevision === activeLogin?.linkRevision));
  }

  function sendLoginInput(ref = {}) {
    const l = activeLogin;
    if (!matchesLogin(ref) || !l?.child || l.status !== "waiting" || linkExpired(l) || !l.oauthUrl ||
        l.preflightOk !== true || l.error || l.child.stdin?.writable === false) {
      return { ok: false, error: "登录目标、链接或阶段已变化，请刷新后核对", login: snapshotLogin() };
    }
    const raw = typeof ref.code === "string" ? ref.code.trim() : "";
    if (!raw || raw.length > 4096 || /[\x00-\x1f\x7f]/.test(ref.code)) {
      return { ok: false, error: "请输入单行授权码", login: snapshotLogin() };
    }
    const state = new URL(l.oauthUrl).searchParams.get("state");
    if (state && raw.includes("#") && raw.slice(raw.indexOf("#") + 1) !== state) {
      return { ok: false, error: "授权码与当前链接不匹配，请重新核对", login: snapshotLogin() };
    }
    l.status = "submitting";
    l.oauthUrl = "";
    try {
      l.child.stdin.write(JSON.stringify({ t: "input", text: raw + "\r" }) + "\n");
      pushLoginLog(l, "已提交授权码，正在等待验证…");
      return { ok: true, login: snapshotLogin(l) };
    } catch {
      l.error = "授权输入结果未知，请等待登录进程结束后刷新";
      return { ok: false, error: l.error, login: snapshotLogin(l) };
    }
  }

  function cancelLogin(ref = {}) {
    if (!matchesLogin(ref)) return { ok: false, error: "登录会话已变化，请刷新", login: snapshotLogin() };
    const sess = activeLogin;
    if (!sess || sess.finishedAt) return { ok: true, login: snapshotLogin() };
    sess.cancelRequested = true;
    sess.finishedAt = Date.now();
    sess.status = "cancelled";
    sess.oauthUrl = "";
    sess.stdoutBuf = "";
    sess.error = "已取消登录";
    sess.notifyReady?.();
    const ch = sess.child;
    sess.child = null;
    if (ch) {
      draining = ch;
      try { if (ch.stdin?.writable) ch.stdin.write(JSON.stringify({ t: "cancel" }) + "\n"); } catch {}
      setTimeout(() => {
        if (draining === ch) try { ch.kill(); } catch {}
      }, 300).unref();
    }
    return { ok: true, login: snapshotLogin() };
  }

  function cleanupAll() {
    cancelLogin();
    if (draining) {
      try { draining.stdin?.end(); } catch {}
      try { draining.kill(); } catch {}
    }
  }

  return {
    resetEnsured,
    isBusy,
    connectionEpoch: () => connection,
    ensureHelper,
    getStatus,
    addAccount: exclusive(addAccount),
    updateAccount: exclusive(updateAccount),
    switchAccount: exclusive(switchAccount),
    logoutAccount: exclusive(logoutAccount),
    removeAccount: exclusive(removeAccount),
    setAccountEnv: exclusive(setAccountEnv),
    setSharedHistory: exclusive(setSharedHistory),
    startLogin,
    getLoginStatus: snapshotLogin,
    sendLoginInput,
    cancelLogin,
    cleanupAll,
  };
}
