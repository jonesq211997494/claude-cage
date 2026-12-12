// One ACP subprocess per turn. new/resume only negotiate identity, modes, models,
// and reasoning effort; never start Claude on detection.
import { identityStore } from './identity.mjs';
import { realpathSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { createProjection } from './projection.mjs';

const UUID = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i;
const MODEL_RE = /^[a-zA-Z0-9._:\-\[\]]{1,80}$/;
const EFFORTS = new Set(['low', 'medium', 'high', 'xhigh', 'max']);
const ALLOWED_IMAGE_MIMES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);
const MAX_IMAGES = 5;
const MAX_IMAGE_B64_CHARS = 8_500_000;
const MAX_IMAGE_DECODED_BYTES = 6 * 1024 * 1024;
const BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;

const AVAILABLE_MODELS = [
  { modelId: 'default', name: '默认模型' },
  { modelId: 'fable', name: 'Claude Fable' },
  { modelId: 'sonnet', name: 'Claude Sonnet' },
  { modelId: 'opus', name: 'Claude Opus' },
  { modelId: 'haiku', name: 'Claude Haiku' },
  { modelId: 'sonnet[1m]', name: 'Claude Sonnet (1M)' },
  { modelId: 'opus[1m]', name: 'Claude Opus (1M)' },
];

const EFFORT_OPTIONS = [
  { value: 'default', name: '默认思考强度' },
  { value: 'low', name: '低 (low)' },
  { value: 'medium', name: '中 (medium)' },
  { value: 'high', name: '高 (high)' },
  { value: 'xhigh', name: '极高 (xhigh)' },
  { value: 'max', name: '最大 (max)' },
];

function parseModelAndEffort(rawModel, rawEffort) {
  let model = typeof rawModel === 'string' ? rawModel.trim() : '';
  let effort = typeof rawEffort === 'string' ? rawEffort.trim().toLowerCase() : '';
  if (model.includes(':')) {
    const idx = model.lastIndexOf(':');
    const tail = model.slice(idx + 1).toLowerCase();
    if (EFFORTS.has(tail)) {
      if (!effort) effort = tail;
      model = model.slice(0, idx).trim();
    }
  }
  if (model === 'default' || !MODEL_RE.test(model)) model = '';
  if (!EFFORTS.has(effort)) effort = '';
  return { model, effort };
}

function parsePromptBlocks(blocks) {
  if (!Array.isArray(blocks) || blocks.length === 0) {
    throw Error('无效或重复的任务');
  }
  const textParts = [];
  const images = [];
  for (const block of blocks) {
    if (!block || typeof block !== 'object') {
      throw Error('无效的任务内容块');
    }
    if (block.type === 'text') {
      if (typeof block.text !== 'string') throw Error('无效的文本内容块');
      textParts.push(block.text);
    } else if (block.type === 'image') {
      if (images.length >= MAX_IMAGES) {
        throw Error(`单轮最多附带 ${MAX_IMAGES} 张图片`);
      }
      const mimeType = typeof block.mimeType === 'string' ? block.mimeType.trim().toLowerCase() : '';
      if (!ALLOWED_IMAGE_MIMES.has(mimeType)) {
        throw Error(`不支持的图片格式：${mimeType || '未知'}`);
      }
      if (typeof block.data !== 'string') {
        throw Error('无效的图片数据');
      }
      const cleaned = block.data.replace(/\s+/g, '');
      if (!cleaned || cleaned.length > MAX_IMAGE_B64_CHARS) {
        throw Error('图片数据为空或超过大小限制（单张上限 6MB）');
      }
      if (!BASE64_RE.test(cleaned) || cleaned.length % 4 === 1) {
        throw Error('图片 base64 编码无效');
      }
      const decoded = Buffer.from(cleaned, 'base64');
      if (decoded.length === 0 || decoded.length > MAX_IMAGE_DECODED_BYTES) {
        throw Error('图片大小超过限制（单张上限 6MB）');
      }
      images.push({ mimeType, data: cleaned });
    } else {
      throw Error('无效或重复的任务');
    }
  }
  const text = textParts.join('\n');
  if (!text.trim() && images.length === 0) {
    throw Error('无效或重复的任务');
  }
  return { text, images };
}

export function serve({
  project,
  remoteRoot,
  stateDir,
  runTurn,
  probeAuth = null,
  maxMode = 'ro',
  allowLocalExec = false,
  defaultModel = '',
  defaultEffort = '',
  input = process.stdin,
  output = process.stdout,
}) {
  const allowWrite = maxMode === 'rw';
  const canLocalExec = Boolean(allowWrite && allowLocalExec);
  const identify = identityStore(stateDir, project, remoteRoot);
  const initPrefs = parseModelAndEffort(defaultModel, defaultEffort);
  let initialized = false, session, active, spent = false;
  const send = message => output.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
  const lines = createInterface({ input, crlfDelay: Infinity });
  const matches = cwd => typeof cwd === 'string' && project && realpathSync.native(cwd) === realpathSync.native(project);

  const availableModes = allowWrite
    ? [
        { id: 'read-only', name: '只读评审' },
        { id: 'acceptEdits', name: '可读写编辑' },
        ...(canLocalExec ? [{ id: 'acceptEdits+localExec', name: '可读写 + 本机算力执行' }] : []),
      ]
    : [{ id: 'read-only', name: '只读评审' }];

  const configOptionsOf = (s) => ([
    {
      id: 'model',
      category: 'model',
      name: '模型',
      currentValue: s.model || 'default',
      options: AVAILABLE_MODELS.map(m => ({ value: m.modelId, name: m.name })),
    },
    {
      id: 'effort',
      category: 'reasoning_effort',
      name: '思考强度',
      currentValue: s.effort || 'default',
      options: EFFORT_OPTIONS,
    },
  ]);

  async function handle(line) {
    let id;
    try {
      const req = JSON.parse(line); id = req.id;
      const p = req.params ?? {};
      if (req.jsonrpc !== '2.0') throw Error('无效的 ACP 请求');
      if (req.method === 'session/cancel') { if (session && p.sessionId === session.id) active?.abort(); return; }
      if (id == null) return;
      const reply = result => send({ id, result });
      switch (req.method) {
        case 'initialize': {
          if (p.protocolVersion !== 1 || initialized) throw Error('不支持的握手');
          initialized = true;
          const isDetectProbe = Boolean(p.clientCapabilities?.auth?.terminal);
          let cageAuth = null;
          if (isDetectProbe && typeof probeAuth === 'function') {
            try { cageAuth = await probeAuth(); } catch {}
          }
          return reply({
            protocolVersion: 1,
            agentCapabilities: {
              sessionCapabilities: { resume: {} },
              promptCapabilities: { image: true },
            },
            agentInfo: { name: 'cage-claude', version: '0.2' },
            ...(cageAuth ? { _meta: { cageAuth } } : {}),
          });
        }
        case 'session/new':
        case 'session/resume': {
          if (!initialized || session || (p.mcpServers?.length ?? 0)) throw Error('无效的会话请求');
          // Do not pretend a probe of a temporary directory verified login or granted access.
          let allowed = false; try { allowed = matches(p.cwd); } catch { /* unmapped */ }
          if (!allowed) throw Error('ACP 可用；此目录未绑定，不代表远端已经登录');
          const resume = req.method === 'session/resume';
          if (resume && (typeof p.sessionId !== 'string' || !UUID.test(p.sessionId))) throw Error('会话编号无效');
          const sid = identify({ meta: p._meta, resume, requested: p.sessionId });
          // If Turn 1 was blocked before prompt handoff, retry the same bound UUID as a fresh remote session.
          const remoteResume = resume ? identify.isLaunched(p._meta) : false;
          session = {
            id: sid,
            resume: remoteResume,
            meta: p._meta,
            modeId: 'read-only',
            mode: 'ro',
            localExec: false,
            model: initPrefs.model,
            effort: initPrefs.effort,
          };
          return reply({
            sessionId: session.id,
            modes: { currentModeId: session.modeId, availableModes },
            models: { currentModelId: session.model || 'default', availableModels: AVAILABLE_MODELS },
            configOptions: configOptionsOf(session),
          });
        }
        case 'session/set_mode': {
          if (!session || p.sessionId !== session.id || spent) throw Error('无效的模式切换请求');
          const modeId = String(p.modeId || '').trim();
          if (modeId === 'read-only') {
            session.modeId = 'read-only';
            session.mode = 'ro';
            session.localExec = false;
          } else if (modeId === 'acceptEdits') {
            if (!allowWrite) throw Error('此项目仅授权只读评审，不允许切换为写入模式');
            session.modeId = 'acceptEdits';
            session.mode = 'rw';
            session.localExec = false;
          } else if (modeId === 'acceptEdits+localExec') {
            if (!allowWrite || !canLocalExec) throw Error('此项目未授权本机算力执行模式');
            session.modeId = 'acceptEdits+localExec';
            session.mode = 'rw';
            session.localExec = true;
          } else {
            throw Error(`不支持的权限模式：${modeId}`);
          }
          return reply({ currentModeId: session.modeId });
        }
        case 'session/set_model': {
          if (!session || p.sessionId !== session.id || spent) throw Error('无效的模型切换请求');
          const raw = String(p.modelId || '').trim();
          if (raw && raw !== 'default' && !MODEL_RE.test(raw)) throw Error('无效的模型标识');
          const parsed = parseModelAndEffort(raw, session.effort);
          session.model = parsed.model;
          session.effort = parsed.effort;
          return reply({ currentModelId: session.model || 'default' });
        }
        case 'session/set_config_option': {
          if (!session || p.sessionId !== session.id || spent) throw Error('无效的配置请求');
          const cid = String(p.configId || '').trim();
          const val = String(p.value || '').trim();
          if (cid === 'model') {
            if (val && val !== 'default' && !MODEL_RE.test(val)) throw Error('无效的模型标识');
            const parsed = parseModelAndEffort(val, session.effort);
            session.model = parsed.model;
            session.effort = parsed.effort;
          } else if (cid === 'effort') {
            const lower = val.toLowerCase();
            if (lower && lower !== 'default' && !EFFORTS.has(lower)) throw Error('无效的思考强度');
            session.effort = lower === 'default' ? '' : lower;
          } else {
            throw Error(`不支持的配置项：${cid}`);
          }
          return reply({ configOptions: configOptionsOf(session) });
        }
        case 'session/prompt': {
          if (!session || p.sessionId !== session.id || spent) {
            throw Error('无效或重复的任务');
          }
          const parsedPrompt = parsePromptBlocks(p.prompt);
          spent = true; active = new AbortController();
          const { signal } = active;
          const projection = createProjection({
            sessionId: session.id,
            remoteRoot,
            update: update => send({ method: 'session/update', params: { sessionId: session.id, update } }),
          });
          let launched = session.resume;
          const onLaunched = () => { if (!launched) { launched = true; identify.markLaunched(session.meta); } };
          try {
            await runTurn({
              sessionId: session.id,
              resume: session.resume,
              mode: session.mode,
              localExec: Boolean(session.localExec),
              model: session.model || undefined,
              effort: session.effort || undefined,
              prompt: parsedPrompt.text,
              images: parsedPrompt.images,
              signal,
              event: projection.event,
              onLaunched,
              onQueueWait: (info) => {
                const msg = typeof info === 'string' ? info : info?.message;
                if (msg) {
                  send({
                    method: 'session/update',
                    params: {
                      sessionId: session.id,
                      update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: msg + '\n' } },
                    },
                  });
                }
              },
            });
            onLaunched();
            signal.throwIfAborted();
            const usage = projection.finish();
            return reply({ stopReason: 'end_turn', ...(usage ? { usage } : {}) });
          } catch (error) {
            if (!(error instanceof PreLaunchFailure)) onLaunched();
            projection.interrupt();
            if (signal.aborted) return reply({ stopReason: 'cancelled' });
            // Never reflect raw stderr, prompts, real paths, or tool result bodies into AgentCollab.
            throw error instanceof TurnFailure ? error : Error('远端结果未确认；未重派任务');
          } finally { active = undefined; }
        }
        default: return send({ id, error: { code: -32601, message: '不支持的请求' } });
      }
    } catch (e) { if (id != null) send({ id, error: { code: -32001, message: e.message } }); }
  }
  lines.on('line', line => { void handle(line); });
  lines.once('close', () => active?.abort());
  return lines;
}
export class TurnFailure extends Error {}
export class PreLaunchFailure extends TurnFailure {}
