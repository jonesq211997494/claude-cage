import { randomUUID } from "node:crypto";
import { changeBlock, seatBlock, validAccountScope } from "./public/account-flow.mjs";

const fail = (code, error) => ({ ok: false, code, error });
const stale = () => fail("STATE_CHANGED", "账号、历史范围或连接已变化，请刷新后重新确认");
const unknown = () => fail("RESULT_UNKNOWN", "操作结果未知，请刷新核对，勿重复提交");

// Bind one confirmation to a single observed account list. No credentials, URLs or history are cached.
function scope(data) {
  return JSON.stringify([data.activeId, data.sharedHistory, data.accounts.map(a => [a.id, a.name, a.createdAt])]);
}

export function createAccountChanges({ readStatus, readSeat, localBusy }) {
  let revision = randomUUID();
  let pending = false;
  let uncertain = false;
  let observed = "";

  function invalidate() {
    revision = randomUUID();
    observed = "";
  }

  async function status() {
    const start = revision;
    if (pending) return fail("SEAT_BUSY", "正在更新账号，请稍后刷新");
    let data;
    try {
      data = await readStatus();
    } catch {
      data = fail("STATUS_UNKNOWN", "无法读取账号状态，请刷新");
    }
    if (start !== revision || pending) return stale();
    if (!changeBlock(data)) {
      // Account status alone cannot distinguish an idle seat from a failed seat probe.
      let seat;
      try { seat = await readSeat(); } catch { seat = null; }
      if (start !== revision || pending) return stale();
      data = { ...data, seat };
    }
    if (changeBlock(data) || localBusy()) {
      invalidate();
      return { ...data, accountRevision: null, resultUnknown: uncertain || !!data?.resultUnknown };
    }
    const next = scope(data);
    if (observed && observed !== next) invalidate();
    observed = next;
    uncertain = false;
    return { ...data, accountRevision: revision, resultUnknown: false };
  }

  async function change(action, body, apply) {
    if (pending) return fail("SEAT_BUSY", "正在更新账号，请稍后刷新");
    if (uncertain) return unknown();
    if (!observed || body?.accountRevision !== revision || body.confirmed !== true) return stale();
    const before = observed;
    invalidate(); // consume even on rejection, before yielding to any other caller
    if (localBusy()) return fail("SEAT_BUSY", "账号操作或登录尚未结束，请刷新后重新确认");
    const ticket = revision;
    pending = true;
    let sent = false;
    try {
      const data = await readStatus();
      const blocked = changeBlock(data);
      if (blocked) return fail("SEAT_BUSY", blocked);
      if (scope(data) !== before || ticket !== revision || body.expectedActiveId !== data.activeId ||
          body.expectedSharedHistory !== data.sharedHistory) return stale();
      if (action === "shared-history") {
        if (typeof body.enabled !== "boolean" || body.enabled === data.sharedHistory) return stale();
      } else if (action === "add") {
        if (body.activate !== true || (body.id && data.accounts.some(a => a.id === body.id))) return stale();
      } else if (action === "switch" || action === "remove") {
        if (!data.accounts.some(a => a.id === body.id) || data.activeId === body.id ||
            (action === "remove" && (body.id === "default" || body.purgeFiles === true))) return stale();
      } else return stale();
      // The account helper fabricates an all-false seat on probe failure. Verify independently.
      const seatError = seatBlock(await readSeat());
      if (seatError || localBusy()) return fail("SEAT_BUSY", seatError || "当前席位正在使用");
      if (ticket !== revision) return stale();
      sent = true;
      const result = await apply();
      if (result?.ok === false && result.code === "SEAT_BUSY") return result;
      const targetId = action === "switch" ? body.id : action === "add" ? result?.addedId : data.activeId;
      const shared = action === "shared-history" ? body.enabled : data.sharedHistory;
      if (ticket !== revision || !validAccountScope(result) || result.activeId !== targetId ||
          result.sharedHistory !== shared ||
          (action === "add" && ((body.id && body.id.trim().toLowerCase() !== targetId) || data.accounts.some(a => a.id === targetId))) ||
          (action === "remove" && result.accounts.some(a => a.id === body.id))) {
        uncertain = true;
        return unknown();
      }
      observed = scope(result);
      return { ...result, accountRevision: revision };
    } catch {
      if (!sent) return fail("SEAT_UNKNOWN", "无法确认当前状态，未切换，请刷新");
      uncertain = true;
      return unknown();
    } finally {
      pending = false;
    }
  }

  return { status, change, invalidate, busy: () => pending };
}
