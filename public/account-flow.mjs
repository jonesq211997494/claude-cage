// Shared by the account view and the local HTTP adapter. Unknown is not idle.
const seatFlags = ["anyBusy", "collabBusy", "ptyClaudeBusy", "desktopRunning", "desktopStarting", "strayClaudeRunning", "localVmActive"];

export function seatBlock(seat) {
  if (seatFlags.some(k => seat?.[k] === true) || seat?.desktopPids?.length || seat?.claudeCliPids?.length) return "席位正在使用，请结束当前任务后刷新";
  if (!seatFlags.every(k => seat?.[k] === false) || seat.ok === false || seat.unknown || seat.resultUnknown || seat.error ||
      [seat.desktopPids, seat.claudeCliPids].some(pids => pids !== undefined && !Array.isArray(pids)) ||
      (seat.holder && !["none", "idle"].includes(seat.holder))) return "无法确认席位空闲，请刷新状态";
  return "";
}

export function validAccountScope(data) {
  if (data?.ok !== true || data.offline || data.resultUnknown || typeof data.sharedHistory !== "boolean" ||
      !Array.isArray(data.accounts) || !data.activeId) return false;
  const ids = new Set();
  for (const a of data.accounts) {
    if (typeof a?.id !== "string" || !a.id || ids.has(a.id) ||
        (a.active !== undefined && a.active !== (a.id === data.activeId))) return false;
    ids.add(a.id);
  }
  return ids.has(data.activeId);
}

export function changeBlock(data) {
  if (data?.resultUnknown) return "上次操作结果未知，请刷新核对，勿重复提交";
  if (!validAccountScope(data)) return "账号或历史范围未知，请刷新状态";
  if (data.login?.active || data.login?.status === "unknown") return "请先核对或结束当前授权";
  return seatBlock(data.seat);
}

export function historyScope(shared) {
  if (shared === true) return "全局共享：所有受管 CLI 账号可见共享会话、待办、计划和共享的 CLAUDE.md。登录凭据仍分开。";
  if (shared === false) return "按账号隔离：CLI 仅显示当前账号的历史，其他账号的独立历史需切回查看。原共享历史留在默认主号。";
  return "历史范围未知，请刷新。";
}

export function changePrompt(data, action, target) {
  const scope = historyScope(data.sharedHistory);
  if (action === "shared-history") {
    const effect = target
      ? "远端会将副号的独立历史合入主号并替换为共享链接。同名文件或独立 CLAUDE.md 可能被覆盖，切回隔离不会还原。请先确认已备份。"
      : "不会按来源拆分或复制原共享会话。副号之后的会话将独立保存。";
    return `当前：${scope}\n切换后：${historyScope(target)}\n\n${effect}\n确定本次更改？`;
  }
  return `当前账号：${data.activeId}\n${action === "remove" ? "移除" : "切换到"}：${target}\n\n${scope}\n本次不会更改历史模式。确定继续？`;
}

export function loginRef(login) {
  return { sessionId: login.sessionId, accountId: login.accountId, linkRevision: login.linkRevision };
}

export function sameLink(a, b) {
  return !!a?.sessionId && a.sessionId === b?.sessionId && a.accountId === b.accountId && a.linkRevision === b.linkRevision;
}

export function canAuthorize(login, target) {
  return login?.active === true && login.status === "waiting" && login.preflightOk === true && !login.error &&
    !!login.sessionId && login.accountId === target && !!login.oauthUrl && Number.isInteger(login.linkRevision);
}
