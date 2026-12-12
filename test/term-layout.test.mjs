import test from 'node:test';
import assert from 'node:assert/strict';
import { environmentKey, layoutKey, projectColor, splitRatio, tabName, resolveLayout, restoreFocus, orderedTabs, canCompare, autoHistoryTarget } from '../public/term-layout.mjs';
import { bindTerminalLayout } from '../public/terminal-layout.mjs';

const cwd = '/demo';
const live = { id: 'a', alive: true, cwd, agent: 'claude', claudeSessionId: 'history' };
const shell = { id: 'b', alive: true, cwd: '/demo/', agent: 'bash' };
const elsewhere = { ...shell, id: 'c', cwd: '/demo2' };
const exited = { ...shell, id: 'd', alive: false };
const records = [live, shell, elsewhere, exited];
const saved = { active: 'a', peer: 'b', mode: 'terminal', axis: 'y', x: 39, y: 65 };

test('environment and project boundaries, no raw host or project paths in keys', () => {
  const status = { connectionMode: 'vmware', hostIp: 'test.invalid', sshPort: 22 };
  const env = environmentKey(status);
  assert.notEqual(env, environmentKey({ ...status, connectionMode: 'vps' }));
  assert.notEqual(env, environmentKey({ ...status, hostIp: 'other.invalid' }));
  assert.notEqual(env, environmentKey({ ...status, sshPort: 2222 }));
  assert.equal(layoutKey(env, cwd), layoutKey(env, '/demo/'));
  assert.notEqual(layoutKey(env, cwd), layoutKey(env, '/Demo'));
  assert.doesNotMatch(layoutKey(env, cwd), /test\.invalid|\/demo/);
  assert.equal(layoutKey(environmentKey(null), cwd), '');
  assert.equal(projectColor(cwd), projectColor(cwd + '/'));
});

test('only existing, live, distinct same-project terminals are paired and swapping keeps both ratios', () => {
  const layout = resolveLayout(saved, records, cwd);
  assert.deepEqual(layout, { ...saved, pinned: [], aliases: [] });
  assert.deepEqual(resolveLayout(layout, records, cwd, shell.id), { ...layout, active: 'b', peer: 'a' });
  for (const peer of ['a', 'missing', 'c', 'd']) {
    assert.equal(resolveLayout({ ...saved, peer }, records, cwd).peer, null);
  }
  assert.equal(canCompare(live, { ...live, id: 'new' }), false);
  assert.equal(resolveLayout({ ...saved, mode: 'split' }, records, cwd).peer, null);
  assert.equal(resolveLayout(saved, [shell], cwd).active, null);
  assert.equal(resolveLayout(saved, [shell], cwd).peer, null);
});

test('restore focus requires agreement of environment, project and live record; no substitution', () => {
  const get = path => resolveLayout(saved, records, path);
  assert.equal(restoreFocus(records, 'a', get), live);
  for (const id of ['b', 'c', 'd', 'lost', undefined]) assert.equal(restoreFocus(records, id, get), null);
  assert.equal(restoreFocus([], 'a', get), null);
});

test('only safe preference fields survive a storage round trip; names and pin order stay local', () => {
  const raw = { ...saved, input: 'never', queuedPrompts: ['never'], output: 'never', ws: {},
    aliases: [null, ['a', 'no'], ['b', ' test\nname '], ['c', 'no'], ['missing', 'no']], pinned: ['c', 'b', 'b', 'missing'] };
  const layout = resolveLayout(raw, records, cwd);
  assert.deepEqual(layout, { ...saved, aliases: [['b', 'test name']], pinned: ['b'] });
  assert.deepEqual(orderedTabs(records, new Set(layout.pinned)), [shell, live, elsewhere, exited]);
  assert.equal(records[0], live);
  assert.equal(Array.from(tabName('好'.repeat(80))).length, 48);
});

test('a late history response cannot replace a restored shell, a draft or an explicit choice', () => {
  const history = [{ sessionId: 'first', cwd }, { sessionId: 'last', cwd }];
  const state = { sessions: new Map(records.map(r => [r.id, r])), cliMemSessions: history };
  assert.equal(autoHistoryTarget(state, 'last'), history[1]);
  assert.equal(autoHistoryTarget(state, 'missing'), history[0]);
  assert.equal(autoHistoryTarget({ ...state, draftNewSession: true }, 'last'), null);
  assert.equal(autoHistoryTarget({ ...state, activeClaudeSid: 'first' }, 'last'), null);
  for (const rec of [shell, exited, { ...shell, agent: 'codex' }, { ...live, claudeSessionId: '' }]) {
    state.sessions.set(rec.id, rec);
    state.activeSessionId = rec.id;
    assert.equal(autoHistoryTarget(state, 'last'), null);
  }
  state.sessions.set(live.id, live);
  assert.deepEqual(autoHistoryTarget(state, 'last'), { sessionId: 'history', cwd });
});

// In-memory stand-ins only. No browser storage, WebSockets, PTYs or app startup.
function layoutFixture(t, initial) {
  const status = { connectionMode: 'vmware', hostIp: 'test.invalid' };
  const env = environmentKey(status);
  const key = layoutKey(env, cwd);
  const storage = new Map([[env, JSON.stringify(initial.active)], [key, JSON.stringify(initial)]]);
  function stub(name, value) {
    const original = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { configurable: true, value });
    t.after(() => {
      if (original) Object.defineProperty(globalThis, name, original);
      else delete globalThis[name];
    });
  }
  stub('window', { addEventListener() {} });
  stub('localStorage', { getItem: k => storage.get(k), setItem: (k, v) => storage.set(k, v) });
  const nodes = new Map();
  function $(id) {
    if (!nodes.has(id)) nodes.set(id, {
      dataset: {}, style: { setProperty() {} }, classList: { add() {}, toggle() {}, remove() {} },
      append(el) { el.parentElement = this; }, setAttribute() {}, setPointerCapture() {},
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 108, height: 108 })
    });
    return nodes.get(id);
  }
  $('termDivider').parentElement = $('termSplitArea');
  const sessions = new Map(records.map(r => {
    const el = $(r.id);
    $('termWrap').append(el);
    return [r.id, { ...r, el, term: { options: {}, blur() {} } }];
  }));
  const state = { status, sessions, cliMode: 'chat' };
  const layout = bindTerminalLayout({ state, $, fit() {}, activate: assert.fail, close: assert.fail });
  function select(id) {
    state.activeSessionId = id;
    layout.select(sessions.get(id));
    layout.sync();
  }
  layout.restore();
  layout.sync();
  return { $, state, layout, select, stored: () => JSON.parse(storage.get(key)) };
}

test('restoring and swapping moves read-only status to the other existing pane; exit collapses it', t => {
  const { $, state, layout, select } = layoutFixture(t, saved);
  assert.equal(state.activeSessionId, live.id);
  assert.equal(layout.peer().id, shell.id);
  assert.equal($(shell.id).parentElement, $('termRefBody'));
  assert.equal(state.sessions.get(shell.id).term.options.disableStdin, true);
  select(shell.id);
  assert.equal(layout.peer().id, live.id);
  assert.equal($(live.id).inert, true);
  assert.equal($(shell.id).parentElement, $('termWrap'));
  assert.equal(state.sessions.get(shell.id).term.options.disableStdin, false);
  state.sessions.get(live.id).alive = false;
  layout.sync();
  assert.equal(layout.peer(), null);
  assert.equal($('termReference').hidden, true);
  assert.equal($(live.id).parentElement, $('termWrap'));
});

test('shell selection preserves project split preference; pointer and keyboard ratios are independent', t => {
  const { $, state, select, stored } = layoutFixture(t, { ...saved, mode: 'split' });
  select(shell.id);
  assert.equal(state.cliMode, 'terminal');
  assert.equal(stored().mode, 'split');
  select(live.id);
  assert.equal(state.cliMode, 'split');
  const divider = $('termDivider');
  divider.onpointerdown({ button: 0, pointerId: 1 });
  divider.onpointermove({ pointerId: 1, clientY: 60 });
  divider.onlostpointercapture({ pointerId: 1 });
  $('btnTermAxis').onclick();
  divider.onkeydown({ key: 'ArrowRight', preventDefault() {} });
  assert.deepEqual([stored().axis, stored().x, stored().y], ['x', 44, 56]);
  divider.ondblclick();
  assert.deepEqual([stored().x, stored().y], [50, 56]);
});

test('bad preferences, extreme drag values and unknown modes degrade safely', () => {
  assert.deepEqual([NaN, Infinity, null, '60', -5, 52.6, 100].map(splitRatio), [50, 50, 50, 50, 20, 53, 80]);
  const layout = resolveLayout({ axis: 'bad', x: -1, y: 100, mode: 'other', aliases: {}, pinned: 2 }, records, cwd);
  assert.deepEqual(layout, { active: null, peer: null, axis: 'x', x: 20, y: 80, mode: 'chat', aliases: [], pinned: [] });
});
