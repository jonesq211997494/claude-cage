// Project Claude stream-json events into ACP updates without leaking file bodies,
// edit diffs, search patterns, or external paths. Supports top-level & subagent tools,
// thinking streaming, and token/cost usage reporting.
import path from 'node:path';

const READ_TOOLS = new Set(['Read']);
const SEARCH_TOOLS = new Set(['Glob', 'Grep']);
const EDIT_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);
const SUBAGENT_TOOLS = new Set(['Agent', 'Task']);

function displayPath(root, input) {
  if (typeof input !== 'string' || !input || /[\p{Cc}\p{Cf}]/u.test(input)) return '（路径不可显示）';
  const rel = path.posix.relative(root, path.posix.resolve(root, input));
  return rel === '..' || rel.startsWith('../') ? '（项目外）' : (rel || '.');
}

function safeLabel(val, fallback = '任务') {
  if (typeof val !== 'string') return fallback;
  const cleaned = val.replace(/[\p{Cc}\p{Cf}]/gu, ' ').replace(/\s+/g, ' ').trim();
  return cleaned ? cleaned.slice(0, 48) : fallback;
}

function num(v) {
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined;
}

function extractUsage(raw) {
  if (!raw || typeof raw !== 'object') return undefined;
  const baseIn = num(raw.input_tokens);
  const cacheCreate = num(raw.cache_creation_input_tokens);
  const inputTokens = baseIn !== undefined ? baseIn + (cacheCreate ?? 0) : cacheCreate;
  const outputTokens = num(raw.output_tokens);
  const cachedReadTokens = num(raw.cache_read_input_tokens);
  const out = {};
  if (inputTokens !== undefined) out.inputTokens = inputTokens;
  if (outputTokens !== undefined) out.outputTokens = outputTokens;
  if (cachedReadTokens !== undefined) out.cachedReadTokens = cachedReadTokens;
  return Object.keys(out).length ? out : undefined;
}

function buildToolDescriptor(root, b, isSubagent) {
  const prefix = isSubagent ? '子代理 · ' : '';
  if (READ_TOOLS.has(b.name)) {
    return { kind: 'read', name: b.name, title: `${prefix}Read · ${displayPath(root, b.input?.file_path)}` };
  }
  if (SEARCH_TOOLS.has(b.name)) {
    return { kind: 'search', name: b.name, title: `${prefix}${b.name} · ${displayPath(root, b.input?.path ?? '.')}` };
  }
  if (EDIT_TOOLS.has(b.name)) {
    const target = b.input?.file_path ?? b.input?.notebook_path;
    return { kind: 'edit', name: b.name, title: `${prefix}${b.name} · ${displayPath(root, target)}` };
  }
  if (SUBAGENT_TOOLS.has(b.name)) {
    const label = safeLabel(b.input?.description || b.input?.subagent_type, '子任务');
    return { kind: 'other', name: b.name, title: `子代理 · ${label}` };
  }
  return null;
}

export function createProjection({ sessionId, remoteRoot, update }) {
  const pending = new Map();
  const seen = new Set();
  let initialized = false, finished = false, lastText = '', finalUsage;
  const text = value => update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: value } });
  const thought = value => update({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: value } });

  function event(o) {
    if (!o || typeof o !== 'object') return;
    const isSubagent = Boolean(o.parent_tool_use_id);
    if (o.session_id != null && o.session_id !== sessionId) throw Error('远端会话编号不匹配');

    if (!isSubagent && o.type === 'system' && o.subtype === 'init') {
      if (o.session_id !== sessionId || initialized) throw Error('远端会话初始化不匹配');
      initialized = true;
      return;
    }
    if (!['assistant', 'user', 'result'].includes(o.type)) return;
    if (!initialized || finished) throw Error('远端事件顺序错误');

    if (o.type === 'result') {
      if (isSubagent) return;
      if (o.session_id !== sessionId || o.subtype !== 'success' || o.is_error) throw Error('远端未成功完成本轮');
      if (pending.size) throw Error('部分工具未返回结果');
      if (typeof o.result === 'string' && o.result && o.result !== lastText) text(o.result);
      finalUsage = extractUsage(o.usage);
      const cost = num(o.total_cost_usd);
      if (cost !== undefined) {
        update({ sessionUpdate: 'usage_update', cost: { amount: cost, currency: 'USD' } });
      }
      finished = true;
      return;
    }

    const blocks = Array.isArray(o.message?.content) ? o.message.content : [];
    if (o.type === 'assistant') {
      let reply = '';
      for (const b of blocks) {
        if (!b || typeof b !== 'object') continue;
        if (b.type === 'thinking' && typeof b.thinking === 'string' && b.thinking) {
          thought(b.thinking);
          continue;
        }
        if (b.type === 'text' && typeof b.text === 'string' && !isSubagent) {
          reply += b.text;
          text(b.text);
          continue;
        }
        if (b.type !== 'tool_use') continue;
        const desc = buildToolDescriptor(remoteRoot, b, isSubagent);
        if (!desc) continue;
        if (typeof b.id !== 'string' || !b.id || seen.has(b.id)) throw Error('工具调用编号无效');
        const tool = { toolCallId: b.id, ...desc };
        seen.add(b.id);
        pending.set(b.id, tool);
        update({ sessionUpdate: 'tool_call', ...tool, status: 'in_progress' });
      }
      if (reply) lastText = reply;
    } else {
      for (const b of blocks) {
        const tool = b?.type === 'tool_result' && pending.get(b.tool_use_id);
        if (!tool) continue;
        pending.delete(b.tool_use_id);
        update({ sessionUpdate: 'tool_call_update', ...tool, status: b.is_error ? 'failed' : 'completed' });
      }
    }
  }

  return {
    event,
    finish() {
      if (!finished) throw Error('本轮未收到远端完成确认，不会自动重发');
      return finalUsage;
    },
    interrupt() {
      for (const tool of pending.values()) {
        update({ sessionUpdate: 'tool_call_update', ...tool, title: `${tool.title}（结果未确认）`, status: 'failed' });
      }
      pending.clear();
    },
  };
}
