import {
  environmentKey, layoutKey, projectPath, projectColor, splitRatio, tabName,
  resolveLayout, restoreFocus, canCompare, orderedTabs
} from './term-layout.mjs';

function read(key) {
  try { return key ? JSON.parse(localStorage.getItem(key)) : null; } catch { return null; }
}

function save(key, value) {
  try { if (key) localStorage.setItem(key, JSON.stringify(value)); } catch { /* keep in memory */ }
}

// Presentation only: the host owns PTY creation, closing, input and session metadata.
export function bindTerminalLayout({ state, $, activate, close, rename, applyMode, fit }) {
  const divider = $('termDivider');
  const area = divider.parentElement;
  const ref = $('termReference');
  const wrap = $('termWrap');
  const layouts = new Map();
  const records = () => [...state.sessions.values()];
  const active = () => state.sessions.get(state.activeSessionId);
  const cwd = () => state.draftNewSession ? state.activeProjPath : active()?.cwd || state.activeTranscriptCwd || state.activeProjPath;
  const env = () => environmentKey(state.status);
  const key = path => layoutKey(env(), path);
  // Missing connection identity: keep projects separate in memory, never persist.
  const cacheKey = path => key(path) || `memory:${projectPath(path)}`;
  const defaults = state.cliMode;
  let drag = null;

  function get(path = cwd()) {
    const k = cacheKey(path);
    if (!layouts.has(k)) layouts.set(k, resolveLayout(read(key(path)), records(), path, undefined, defaults));
    return layouts.get(k);
  }

  function update(path, changes, selectedId) {
    const next = { ...get(path), ...changes };
    const layout = resolveLayout(next, records(), path, selectedId ?? next.active, defaults);
    layouts.set(cacheKey(path), layout);
    save(key(path), layout);
    return layout;
  }

  function select(rec) {
    const layout = update(rec.cwd, {}, rec.id);
    save(env(), rec.id);
    // Shell tabs need a terminal display, not a change to the project's chat preference.
    state.cliMode = rec.agent === 'claude' ? layout.mode : 'terminal';
  }

  function restore() {
    // Called after the host's existing session list has been mounted, never before it.
    layouts.clear();
    if (state.activeSessionId || state.draftNewSession || state.activeClaudeSid) return;
    const rec = restoreFocus(records(), read(env()), get);
    if (!rec) return;
    state.activeSessionId = rec.id;
    state.cliMode = rec.agent === 'claude' ? get(rec.cwd).mode : 'terminal';
    rec.el.classList.add('active');
  }

  function rememberMode(mode) {
    update(cwd(), { mode, peer: null });
  }

  function compare(rec) {
    if (!canCompare(active(), rec)) return;
    const peer = get().peer === rec.id ? null : rec.id;
    state.cliMode = 'terminal';
    update(cwd(), { mode: 'terminal', active: active().id, peer });
    applyMode();
    render();
  }

  function peer() {
    const other = state.sessions.get(get().peer);
    return state.cliMode === 'terminal' && !state.draftNewSession && canCompare(active(), other) ? other : null;
  }

  function resize(layout) {
    const n = layout[layout.axis];
    area.dataset.axis = layout.axis;
    area.style.setProperty('--split-tracks', `minmax(0,${n}fr) 8px minmax(0,${100 - n}fr)`);
    divider.setAttribute('aria-orientation', layout.axis === 'x' ? 'vertical' : 'horizontal');
    divider.setAttribute('aria-valuenow', n);
    $('btnTermAxis').textContent = layout.axis === 'x' ? '改为上下' : '改为左右';
    fit();
  }

  function sync() {
    const other = peer();
    for (const rec of records()) {
      const secondary = rec === other;
      const parent = secondary ? $('termRefBody') : wrap;
      if (rec.el.parentElement !== parent) {
        rec.term.blur();
        rec.term.options.disableStdin = secondary;
        rec.el.inert = secondary;
        parent.append(rec.el);
      }
      rec.el.classList.toggle('active', rec === active());
    }
    ref.hidden = !other;
    $('termRefLabel').textContent = other ? `只读对照 · ${title(other)} · 点击切为主终端` : '';
    $('btnTermEndCompare').hidden = !other;
    const divided = Boolean(other || state.cliMode === 'split');
    area.classList.toggle('divided', divided);
    $('termTools').hidden = !state.sessions.size && !divided;
    $('btnTermAxis').hidden = !divided;
    $('btnCliWorkspacePicker').style.borderLeft = `3px solid ${projectColor(cwd())}`;
    if (divided) resize(get());
  }

  $('btnTermEndCompare').onclick = () => compare(peer());
  $('termRefLabel').onclick = () => { const rec = peer(); if (rec) activate(rec.id); };
  $('btnTermAxis').onclick = () => resize(update(cwd(), { axis: get().axis === 'x' ? 'y' : 'x' }));
  divider.onpointerdown = e => {
    if (e.button !== 0 || drag) return;
    divider.setPointerCapture(e.pointerId);
    drag = { pointer: e.pointerId, layout: get() };
    divider.classList.add('dragging');
  };
  divider.onpointermove = e => {
    if (drag?.pointer !== e.pointerId || drag.layout !== get()) return;
    const rect = area.getBoundingClientRect();
    const { axis } = drag.layout;
    const pos = axis === 'x' ? e.clientX - rect.left : e.clientY - rect.top;
    const span = axis === 'x' ? rect.width : rect.height;
    if (span <= 8) return;
    drag.layout[axis] = splitRatio(100 * (pos - 4) / (span - 8));
    resize(drag.layout);
  };
  divider.onlostpointercapture = e => {
    if (drag?.pointer !== e.pointerId) return;
    if (drag.layout === get()) update(cwd(), {});
    drag = null;
    divider.classList.remove('dragging');
  };
  divider.ondblclick = () => resize(update(cwd(), { [get().axis]: 50 }));
  divider.onkeydown = e => {
    const { axis } = get();
    const keys = axis === 'x' ? ['ArrowLeft', 'ArrowRight'] : ['ArrowUp', 'ArrowDown'];
    if (!keys.includes(e.key)) return;
    e.preventDefault();
    resize(update(cwd(), { [axis]: get()[axis] + (keys[0] === e.key ? -5 : 5) }));
  };

  const title = rec => new Map(get(rec.cwd).aliases).get(rec.id) || rec.title || rec.agent;
  const pinned = rec => get(rec.cwd).pinned.includes(rec.id);
  const tabs = () => orderedTabs(records(), new Set(records().filter(pinned).map(s => s.id)));

  function renameTab(rec) {
    if (!rec || !state.sessions.has(rec.id)) return;
    if (rec.claudeSessionId) return rename({ sessionId: rec.claudeSessionId, title: title(rec) });
    const text = prompt('本机标签名称（留空恢复默认）', title(rec));
    if (text === null) return;
    const aliases = new Map(get(rec.cwd).aliases);
    aliases.set(rec.id, tabName(text));
    update(rec.cwd, { aliases: [...aliases] });
    render();
  }

  function togglePin(rec) {
    const pins = new Set(get(rec.cwd).pinned);
    if (!pins.delete(rec.id)) pins.add(rec.id);
    update(rec.cwd, { pinned: [...pins] });
    render();
  }

  function render() {
    sync();
    const bar = $('termTabsBar');
    const sb = $('sbSessionList');
    bar.replaceChildren();
    sb.replaceChildren();
    for (const rec of tabs()) {
      const selected = state.view === 'terminal' && rec === active();
      const badge = `<span class="dot ${rec.alive ? 'ok' : ''}"></span>`;
      const row = document.createElement('button');
      row.className = `nav-item ${selected ? 'active' : ''}`;
      row.innerHTML = `${badge}<span class="grow"></span><span class="x-btn">×</span>`;
      row.querySelector('.grow').textContent = (pinned(rec) ? '★ ' : '') + title(rec);
      row.onclick = e => e.target.closest('.x-btn') ? close(rec.id) : activate(rec.id);
      row.title = `${title(rec)} · ${rec.cwd}`;
      sb.append(row);
      const tab = document.createElement('div');
      tab.className = `t-tab ${selected ? 'active' : ''} ${rec === peer() ? 'compared' : ''}`;
      tab.style.setProperty('--project-color', projectColor(rec.cwd));
      tab.innerHTML = badge;
      function button(cls, text, label, action) {
        const b = document.createElement('button');
        b.className = cls;
        b.textContent = text;
        b.title = label;
        b.setAttribute('aria-label', label);
        b.onclick = action;
        tab.append(b);
        return b;
      }
      const pin = pinned(rec);
      button('tx tab-pin', pin ? '★' : '☆', pin ? '取消标签置顶' : '本机标签置顶', () => togglePin(rec)).setAttribute('aria-pressed', pin);
      button('tab-name', title(rec), `${row.title} · F2 重命名 · Ctrl+Alt+方向键切换`, () => activate(rec.id));
      if (!state.draftNewSession && canCompare(active(), rec)) {
        button('tx tab-compare', rec === peer() ? '收起' : '对照', '同项目已有终端只读对照，不启动新进程', () => compare(rec));
      }
      button('tx', '×', `关闭终端 ${title(rec)}`, () => close(rec.id));
      bar.append(tab);
      if (selected) tab.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    }
  }

  function renameCurrent() {
    if (state.draftNewSession) return;
    if (state.cliMode !== 'terminal' && state.activeClaudeSid && state.activeClaudeSid !== active()?.claudeSessionId) {
      const item = state.cliMemSessions.find(m => m.sessionId === state.activeClaudeSid);
      if (item) rename(item);
    } else renameTab(active());
  }
  $('btnTermRename').onclick = renameCurrent;

  window.addEventListener('keydown', e => {
    if (state.view !== 'terminal' || e.isComposing || e.metaKey || e.shiftKey ||
        document.querySelector('.modal-bg.open, #licenseGate.open, #localVmModalBg.open, #imgLightbox.open')) return;
    if (e.target.closest?.('input,textarea,select,[contenteditable=true]') &&
        e.target !== $('termInput') && !wrap.contains(e.target)) return;
    const f2 = e.key === 'F2' && !e.ctrlKey && !e.altKey;
    const cycle = e.ctrlKey && e.altKey && ['ArrowLeft', 'ArrowRight'].includes(e.key);
    if (!f2 && !cycle) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    if (e.repeat) return;
    if (f2) return renameCurrent();
    const list = tabs();
    if (!list.length) return;
    const i = list.indexOf(active());
    activate(list[i < 0 ? 0 : (i + list.length + (e.key === 'ArrowLeft' ? -1 : 1)) % list.length].id);
  }, true);

  const isSelected = rec => get(rec.cwd).active === rec.id;
  return { render, sync, select, restore, rememberMode, peer, isSelected };
}
