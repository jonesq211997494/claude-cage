// Closing a window is not a request to terminate user work. Recheck the
// generation and local state after every asynchronous preflight.
import { seatBlock } from './public/account-flow.mjs';

export function hasActiveJobs(jobs) {
  return !Array.isArray(jobs) || jobs.some(j => !j || j.busy || ['pending','unconfirmed'].includes(j.stopState) ||
    (['timeout','killed'].includes(j.status) && j.stopState !== 'confirmed') ||
    !['completed','failed','timeout','killed'].includes(j.status));
}

export async function exitWhenIdle({ mode, policy, blocked, readSeat, readJobs, vmRunning, commit }) {
  try {
    if (blocked() || !['shutdown','suspend','signal'].includes(policy)) return false;
    let vm = false;
    if (mode === 'vps') {
      if (seatBlock(await readSeat()) || blocked()) return false;
    } else if (mode === 'vmware') {
      if (policy !== 'signal') vm = await vmRunning();
      if (typeof vm !== 'boolean' || blocked()) return false;
    } else return false;
    if (hasActiveJobs(await readJobs()) || blocked()) return false;
    // commit must synchronously close admission before its first await.
    return await commit(vm, policy) === true;
  } catch { return false; }
}
