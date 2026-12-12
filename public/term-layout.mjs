// Browser-only preferences. Neither terminal output nor session objects belong in this store.
const modes = ["chat", "split", "terminal"];
const colors = ["#408bc9", "#b374d0", "#289e85", "#d98a36", "#d56380", "#7385dc", "#86a643"];

export function projectPath(cwd) {
  return String(cwd || "/home/dev").replace(/\/+$/, "") || "/";
}

// Stable UI identifiers, not credentials or authorization decisions. Avoid raw host/path keys.
function hash(text, seed = 2166136261) {
  for (let i = 0; i < text.length; i++) seed = Math.imul(seed ^ text.charCodeAt(i), 16777619);
  return seed >>> 0;
}

function key(parts) {
  const text = JSON.stringify(parts);
  return `${hash(text).toString(36)}-${hash(text, 5381).toString(36)}`;
}

export function environmentKey(status) {
  if (!status?.connectionMode || !status.hostIp) return "";
  return `cage.term.${key([status.connectionMode, status.hostIp, Number(status.sshPort) || 22])}`;
}

export function layoutKey(env, cwd) {
  return env ? `${env}.${key(projectPath(cwd))}` : "";
}

export function projectColor(cwd) {
  return colors[hash(projectPath(cwd)) % colors.length];
}

export function splitRatio(value) {
  return Number.isFinite(value) ? Math.max(20, Math.min(80, Math.round(value))) : 50;
}

export function tabName(text) {
  return typeof text === "string" ? Array.from(text.replace(/[\x00-\x1f\x7f]/g, " ").trim()).slice(0, 48).join("") : "";
}

export function canCompare(primary, other) {
  return Boolean(primary?.alive && other?.alive && primary.id !== other.id &&
    projectPath(primary.cwd) === projectPath(other.cwd) &&
    !(primary.agent === "claude" && other.agent === "claude"));
}

// Only explicitly mounted PTYs in this project can ever be selected. Switching to the
// second pane swaps roles rather than showing the same xterm twice.
export function resolveLayout(saved, sessions, cwd, selectedId, defaultMode = "chat") {
  const tabs = sessions.filter(s => projectPath(s.cwd) === projectPath(cwd));
  const previous = tabs.find(s => s.id === saved?.active && s.alive);
  const active = selectedId === undefined ? previous : tabs.find(s => s.id === selectedId);
  const candidate = active && active.id === saved?.peer ? previous : tabs.find(s => s.id === saved?.peer);
  const mode = modes.includes(saved?.mode) ? saved.mode : modes.includes(defaultMode) ? defaultMode : "chat";
  const peer = mode === "terminal" && canCompare(active, candidate) ? candidate.id : null;
  const pinned = new Set(Array.isArray(saved?.pinned) ? saved.pinned : []);
  const aliases = new Map((Array.isArray(saved?.aliases) ? saved.aliases : []).filter(Array.isArray));
  return {
    active: active?.id || null, peer, mode,
    axis: saved?.axis === "y" ? "y" : "x",
    x: splitRatio(saved?.x), y: splitRatio(saved?.y),
    pinned: tabs.filter(s => pinned.has(s.id)).map(s => s.id),
    aliases: tabs.filter(s => !s.claudeSessionId && tabName(aliases.get(s.id)))
      .map(s => [s.id, tabName(aliases.get(s.id))])
  };
}

export function orderedTabs(sessions, pinned) {
  return [...sessions].sort((a, b) => Number(pinned.has(b.id)) - Number(pinned.has(a.id)));
}

export function restoreFocus(sessions, lastId, layoutFor) {
  return sessions.find(s => s.alive && s.id === lastId && layoutFor(s.cwd).active === s.id) || null;
}

// Recheck selection after the history request, not when it was started.
export function autoHistoryTarget(state, lastId) {
  if (state.draftNewSession || state.activeClaudeSid) return null;
  const active = state.sessions.get(state.activeSessionId);
  if (active) {
    return active.agent === 'claude' && active.alive && active.claudeSessionId
      ? { sessionId: active.claudeSessionId, cwd: active.cwd } : null;
  }
  return state.cliMemSessions.find(s => s.sessionId === lastId) || state.cliMemSessions[0] || null;
}
