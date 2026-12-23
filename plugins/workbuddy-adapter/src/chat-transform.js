/* WorkBuddy SSE → OpenAI Chat 转换层（纯函数，可并发重入）。
 * 映射依据：prep/upstream-chat-protocol.md §4.2–§4.5；对外输出按白名单重建（P1-2），
 * 上游 error 非 null 不透传（P0-3），业务码只进插件日志。
 */
import {
  CLIENT_FINGERPRINT_PREFIXES,
  DEFAULT_SYSTEM_PROMPT,
  MAX_AGGREGATE_BYTES,
  MAX_SSE_FRAME_BYTES,
  MAX_TOOL_CALLS,
} from './constants.js';

export function mapFinishReason(value, hasToolCalls = false) {
  const text = String(value ?? '').trim();
  if (!text) return hasToolCalls ? 'tool_calls' : 'stop';
  if (text === 'stop') return 'stop';
  if (text === 'tool_calls') return 'tool_calls';
  if (text === 'length') return 'length';
  if (text === 'content_filter' || text === 'content-filter' || text === 'refusal') {
    return 'content_filter';
  }
  return text; // 未知字符串保持 string 契约（prep §4.5）
}

/**
 * system/developer 文本是否命中已知会导致上游 400 的客户端指纹。
 * Claude Code 2.1.346 sdk-cli 的 system 为多块（billing header / Claude Agent SDK 文案 / 行为指引），
 * 经 Anthropic→OpenAI 转换后以 `\n\n` 拼成一条字符串；首块命中或任一 `\n\n` 分块命中即视为指纹整条剥离。
 * 仅用于 system/developer，不碰 user 内容。
 */
export function isClientFingerprintSystem(content) {
  if (typeof content !== 'string') return false;
  const trimmed = content.trim();
  if (!trimmed) return false;
  const matches = (text) => CLIENT_FINGERPRINT_PREFIXES.some(
    (prefix) => text === prefix || text.startsWith(prefix),
  );
  if (matches(trimmed)) return true;
  return trimmed.split(/\n{2,}/).some((block) => {
    const text = block.trim();
    return text !== '' && matches(text);
  });
}

/** 上游请求体构造（OpenAI 入参 → WorkBuddy /v2/chat/completions）。 */
export function createUpstreamRequestBody(validated, { promptCacheKey = undefined } = {}) {
  const source = validated.body || {};
  const body = {};
  const passKeys = [
    'model',
    'tools',
    'tool_choice',
    'temperature',
    'max_tokens',
    'max_completion_tokens',
    'top_p',
    'stop',
    'presence_penalty',
    'frequency_penalty',
    'response_format',
    'seed',
    'user',
    'reasoning_effort',
    'verbosity',
    'reasoning_summary',
  ];
  for (const key of passKeys) {
    if (source[key] !== undefined) body[key] = source[key];
  }
  body.stream = true; // 上游只接受流式（协议笔记 §1）
  body.stream_options = { include_usage: true }; // usage 帧更可靠（协议笔记 §4.1.1）
  if (promptCacheKey) body.prompt_cache_key = promptCacheKey;

  const messages = [];
  for (const message of validated.messages) {
    let role = message.role;
    let content = message.content;
    if (role === 'developer') role = 'system'; // developer 不在上游白名单（协议笔记 §2）
    if (role === 'system' && typeof content === 'string') {
      // system 指纹剥离（P1-5）：仅对 system/developer 做精确前缀/分块匹配，不碰用户提示词
      if (isClientFingerprintSystem(content)) continue;
    }
    const item = { role, content: content === undefined ? null : content };
    // 工具调用轮次透传（OpenAI 标准形态）：assistant.tool_calls / tool.tool_call_id，
    // 白名单重建防未知字段注入；没有就完全不带，形状与旧版一致。
    if (role === 'assistant' && Array.isArray(message.tool_calls) && message.tool_calls.length > 0) {
      const rebuilt = message.tool_calls
        .filter((call) => call && typeof call === 'object' && !Array.isArray(call) && call.function && typeof call.function === 'object')
        .map((call) => {
          const item = {
            function: {
              name: typeof call.function.name === 'string' ? call.function.name : '',
              arguments: typeof call.function.arguments === 'string' ? call.function.arguments : '',
            },
          };
          if (typeof call.id === 'string' && call.id) item.id = call.id;
          if (typeof call.type === 'string' && call.type) item.type = call.type;
          return item;
        });
      if (rebuilt.length > 0) item.tool_calls = rebuilt;
    }
    if (role === 'tool' && typeof message.tool_call_id === 'string' && message.tool_call_id) {
      item.tool_call_id = message.tool_call_id;
    }
    messages.push(item);
  }
  if (!messages.some((message) => message.role === 'system')) {
    messages.unshift({ role: 'system', content: '__WB_DEFAULT_SYSTEM__' });
  }
  body.messages = messages;

  if (typeof body.tool_choice === 'object' && body.tool_choice !== null) {
    const name = typeof body.tool_choice.function?.name === 'string' ? body.tool_choice.function.name : '';
    body.tool_choice = name || 'auto'; // 上游 tool_choice 是字符串（协议笔记 §2）
  }
  if (body.tool_choice === 'none' && Array.isArray(body.tools)) {
    delete body.tools;
  }
  return body;
}

/** 用默认 system 提示词实例化占位符（避免把客户端内容拼进插件常量）。 */
export function materializeSystemPrompt(upstreamBody, defaultPrompt) {
  const messages = Array.isArray(upstreamBody.messages) ? upstreamBody.messages : [];
  for (const message of messages) {
    if (message.role === 'system' && message.content === '__WB_DEFAULT_SYSTEM__') {
      message.content = defaultPrompt;
    }
  }
  return upstreamBody;
}

/** 流内错误帧判定：`error` 非 null 才是错误；普通帧常见 `"error":null`（协议笔记 §4）。 */
export function upstreamErrorOf(chunk) {
  if (!chunk || typeof chunk !== 'object') return null;
  const error = chunk.error;
  if (error && typeof error === 'object') {
    return {
      codeText: String(error.code ?? '').trim(),
      message: typeof error.message === 'string' ? error.message : '',
      requestId: typeof error.requestId === 'string' ? error.requestId : '',
    };
  }
  return null;
}

/** 模型不存在文案（协议笔记 §5）：按 400 client_error 处理，不罚账号。 */
export function messageMentionsMissingModel(message = '') {
  const text = String(message ?? '').toLowerCase();
  return (
    text.includes('service info not found')
    || text.includes('no such model')
    || /model \[.*\].*not found/.test(text)
    || (text.includes('not found') && text.includes('model'))
  );
}

/** 工具调用增量累积器：自持按 index 分槽，兼容「纯增量」与「累计快照」双模式（协议笔记 §4.3）。 */
export function createToolCallAccumulator() {
  const slots = new Map();
  let sealed = false;
  function slotOf(index) {
    let slot = slots.get(index);
    if (!slot) {
      slot = { id: '', type: '', name: '', arguments: '' };
      slots.set(index, slot);
    }
    return slot;
  }
  return {
    /** 输入一个上游 tool_calls 增量数组，返回应对下游输出的纯增量数组（可能为空）。 */
    ingest(list) {
      if (!Array.isArray(list) || sealed) return [];
      const out = [];
      for (const call of list) {
        if (!call || typeof call !== 'object') continue;
        const index = Number.isInteger(call.index) ? call.index : 0;
        const incoming = { id: call.id, type: call.type, name: call.function?.name, args: call.function?.arguments };
        // 空壳 tool_call（无 id、无函数名、无参数，如上游文本回复末尾的占位帧）不建槽、不输出
        if (
          !(typeof incoming.id === 'string' && incoming.id)
          && !(typeof incoming.name === 'string' && incoming.name)
          && !(typeof incoming.args === 'string' && incoming.args)
        ) {
          continue;
        }
        const slot = slotOf(index);
        // 下游统一发 OpenAI 形状：{index, id?, type?, function?: {name?, arguments?}}（只发纯增量）
        const emit = { index };
        const fn = {};
        let changed = false;
        if (typeof incoming.id === 'string' && incoming.id && incoming.id !== slot.id) {
          if (slot.id && slot.id !== incoming.id) return null; // 冲突：按错误帧处理
          slot.id = incoming.id;
          emit.id = incoming.id;
          changed = true;
        }
        if (typeof incoming.type === 'string' && incoming.type && incoming.type !== slot.type) {
          slot.type = incoming.type;
          emit.type = incoming.type;
          changed = true;
        }
        if (typeof incoming.name === 'string' && incoming.name) {
          if (slot.name && incoming.name === slot.name) {
            // 快照模式：同名重复 = 未变化，跳过
          } else if (!slot.name) {
            slot.name = incoming.name;
            fn.name = incoming.name;
            changed = true;
          } else {
            return null; // 同一 index 出现不同函数名 → 冲突
          }
        }
        if (typeof incoming.args === 'string' && incoming.args) {
          if (incoming.args === slot.arguments) {
            // 快照模式：未变化
          } else if (!slot.arguments) {
            slot.arguments = incoming.args;
            fn.arguments = incoming.args;
            changed = true;
          } else if (incoming.args.startsWith(slot.arguments)) {
            // 快照模式：入值是已累积值的扩展 → 只补缺失后缀
            const addition = incoming.args.slice(slot.arguments.length);
            slot.arguments = incoming.args;
            fn.arguments = addition;
            changed = true;
          } else {
            // 纯增量模式：入值是下一段增量 → 追加
            slot.arguments += incoming.args;
            fn.arguments = incoming.args;
            changed = true;
          }
        }
        if (changed) {
          if (Object.keys(fn).length > 0) emit.function = fn;
          out.push(emit);
        }
      }
      return out;
    },
    seal() {
      sealed = true;
    },
    /** 非流式聚合输出：完整 tool_calls 数组（id 缺省 `call_{i}` 兜底，arguments 缺省 `{}`）。 */
    toList() {
      return [...slots.entries()]
        .sort((a, b) => a[0] - b[0])
        .map(([index, slot], order) => ({
          id: slot.id || `call_${order}`,
          type: slot.type || 'function',
          function: { name: slot.name || '', arguments: slot.arguments || '{}' },
        }));
    },
    hasAny() {
      return slots.size > 0;
    },
  };
}

/** 非流式聚合状态机：把上游 chunk 白名单重建后累积为 OpenAI chat.completion。 */
export function createAggregateState(model) {
  const tools = createToolCallAccumulator();
  let content = '';
  let reasoning = '';
  let refusal = '';
  let finishReason = '';
  let usage = null;
  let bytes = 0;
  let frames = 0;
  let overflow = false;
  return {
    get overflow() {
      return overflow;
    },
    get frameCount() {
      return frames;
    },
    ingestChunk(chunk) {
      frames += 1;
      const choice = Array.isArray(chunk.choices) ? chunk.choices[0] : null;
      const delta = choice?.delta || choice?.message || null;
      if (delta && typeof delta === 'object') {
        if (typeof delta.content === 'string' && delta.content) {
          bytes += Buffer.byteLength(delta.content, 'utf8');
          content += delta.content;
        }
        if (typeof delta.reasoning_content === 'string' && delta.reasoning_content) {
          bytes += Buffer.byteLength(delta.reasoning_content, 'utf8');
          reasoning += delta.reasoning_content.replace(/^Thought:\s*\d+ms\n/, '');
        }
        if (typeof delta.refusal === 'string' && delta.refusal) refusal += delta.refusal;
        if (Array.isArray(delta.tool_calls)) {
          if (tools.ingest(delta.tool_calls) === null) return false;
          bytes += 256;
        }
      }
      if (choice && typeof choice.finish_reason === 'string' && choice.finish_reason) {
        finishReason = choice.finish_reason;
      }
      if (chunk.usage && typeof chunk.usage === 'object') {
        usage = {
          prompt_tokens: Number(chunk.usage.prompt_tokens) || 0,
          completion_tokens: Number(chunk.usage.completion_tokens) || 0,
          total_tokens: Number(chunk.usage.total_tokens) || 0,
        };
      }
      if (bytes > MAX_AGGREGATE_BYTES) overflow = true;
      return true;
    },
    hasOutput() {
      return frames > 0;
    },
    finishReasonOf() {
      const mapped = mapFinishReason(finishReason, tools.hasAny());
      return mapped;
    },
    build() {
      const message = { role: 'assistant', content: content || null };
      if (reasoning) message.reasoning_content = reasoning;
      if (refusal) message.refusal = refusal;
      const toolCallList = tools.toList();
      if (toolCallList.length > 0) message.tool_calls = toolCallList;
      return {
        id: `chatcmpl-${randomIdSuffix()}`,
        object: 'chat.completion',
        created: Math.floor(Date.now() / 1000),
        model,
        choices: [
          {
            index: 0,
            message,
            finish_reason: mapFinishReason(finishReason, toolCallList.length > 0),
          },
        ],
        usage: usage || { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
      };
    },
  };
}

function randomIdSuffix() {
  return Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-6);
}

/** 下游 chunk 白名单重建（P1-2）：上游 id/system_fingerprint/service_tier/credit/未知键丢弃，插件自生成 id。 */
export function buildDownstreamChunk(upstreamChunk, model, { hasEmittedRole = false } = {}) {
  const choice = Array.isArray(upstreamChunk.choices) ? upstreamChunk.choices[0] : null;
  const deltaSource = choice?.delta || choice?.message || null;
  const delta = {};
  let emitted = false;
  if (deltaSource && typeof deltaSource === 'object') {
    if (deltaSource.role && !hasEmittedRole) {
      delta.role = 'assistant';
      emitted = true;
    }
    if (typeof deltaSource.content === 'string' && deltaSource.content) {
      delta.content = deltaSource.content;
      emitted = true;
    }
    if (typeof deltaSource.reasoning_content === 'string' && deltaSource.reasoning_content) {
      delta.reasoning_content = deltaSource.reasoning_content.replace(/^Thought:\s*\d+ms\n/, '');
      emitted = true;
    }
    if (typeof deltaSource.refusal === 'string' && deltaSource.refusal) {
      delta.refusal = deltaSource.refusal;
      emitted = true;
    }
    if (Array.isArray(deltaSource.tool_calls) && deltaSource.tool_calls.length > 0) {
      delta.tool_calls = deltaSource.tool_calls;
      emitted = true;
    }
    if (typeof deltaSource.function_call === 'object' && deltaSource.function_call) {
      // legacy function_call → tool_calls 形态
      delta.tool_calls = [
        {
          index: 0,
          id: deltaSource.function_call.name || undefined,
          type: 'function',
          function: { name: deltaSource.function_call.name, arguments: deltaSource.function_call.arguments },
        },
      ];
      emitted = true;
    }
  }
  const finish = choice && typeof choice.finish_reason === 'string' && choice.finish_reason
    ? mapFinishReason(choice.finish_reason, Array.isArray(delta.tool_calls))
    : null;
  const chunk = {
    id: `chatcmpl-${randomIdSuffix()}`,
    object: 'chat.completion.chunk',
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [{ index: Number(choice?.index) || 0, delta, finish_reason: finish }],
  };
  if (upstreamChunk.usage && typeof upstreamChunk.usage === 'object') {
    chunk.usage = {
      prompt_tokens: Number(upstreamChunk.usage.prompt_tokens) || 0,
      completion_tokens: Number(upstreamChunk.usage.completion_tokens) || 0,
      total_tokens: Number(upstreamChunk.usage.total_tokens) || 0,
    };
  }
  return { chunk, emitted, finishReason: finish };
}

/** SSE 帧解析缓冲：无结束符的上游帧有 1 MiB 上界（P0-4），超限由调用方 abort。
 * R2：CRLF 行尾统一归一为 LF（含跨块拆分的 `\r` + `\n`）；帧间以 `\n\n` 切分。 */
export function createSseParser() {
  let buffer = '';
  return {
    feed(text) {
      buffer = (buffer + String(text ?? '')).replace(/\r\n/g, '\n');
      if (buffer.length > MAX_SSE_FRAME_BYTES) return { overflow: true, frames: [] };
      const frames = [];
      let index;
      while ((index = buffer.indexOf('\n\n')) >= 0) {
        frames.push(buffer.slice(0, index));
        buffer = buffer.slice(index + 2);
      }
      return { overflow: false, frames };
    },
    reset() {
      buffer = '';
    },
  };
}

/** 上游行 → 语义事件（注释/非 data 行忽略；`[DONE]` 单独标记）。 */
export function interpretSseFrame(frame) {
  for (const line of frame.split('\n')) {
    const text = line.trim();
    if (!text || !text.startsWith('data:')) continue; // 注释 / 非 data 行忽略（协议笔记 §4）
    const payload = text.slice(5).trim();
    if (payload === '[DONE]') return { kind: 'done' };
    try {
      const chunk = JSON.parse(payload);
      if (!chunk || typeof chunk !== 'object' || Array.isArray(chunk)) return { kind: 'unparseable' };
      return { kind: 'chunk', chunk };
    } catch {
      return { kind: 'unparseable' };
    }
  }
  return { kind: 'empty' };
}
