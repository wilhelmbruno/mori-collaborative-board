/**
 * Provider adapters for the MCP eval harness.
 *
 * Each provider exposes `complete({ system, transcript, tools, context })`
 * where `transcript` is provider-neutral:
 *
 *   { role: 'user',      text }
 *   { role: 'assistant', text, toolCalls: [{ id, name, args, parseError? }] }
 *   { role: 'tool',      results: [{ id, name, text, isError }] }
 *
 * The provider converts that into its own wire format, so the harness loop
 * stays identical for OpenAI-compatible, Anthropic, and the offline mock.
 */

export const DEFAULT_OPENAI_BASE = 'https://api.openai.com/v1';
export const DEFAULT_ANTHROPIC_BASE = 'https://api.anthropic.com';

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function trimBase(url) {
  return url.replace(/\/+$/, '');
}

function usageFrom(usage) {
  if (!usage) return { promptTokens: 0, completionTokens: 0, totalTokens: 0 };
  const promptTokens = usage.prompt_tokens ?? usage.input_tokens ?? 0;
  const completionTokens = usage.completion_tokens ?? usage.output_tokens ?? 0;
  return {
    promptTokens,
    completionTokens,
    totalTokens: usage.total_tokens ?? promptTokens + completionTokens,
  };
}

function parseArguments(raw) {
  if (raw === undefined || raw === null || raw === '') return { args: {} };
  if (typeof raw === 'object') return { args: raw };
  try {
    return { args: raw.trim() ? JSON.parse(raw) : {} };
  } catch (error) {
    return {
      args: {},
      parseError: `arguments were not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

/** POST JSON with a timeout and a couple of retries for 429/5xx/network errors. */
async function postJson(url, headers, body, { timeoutMs, retries = 2 }) {
  let lastError;
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetch(url, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      const text = await response.text();
      if (response.ok) {
        try {
          return JSON.parse(text);
        } catch {
          throw new Error(`provider returned non-JSON (HTTP ${response.status})`);
        }
      }
      const retryable = response.status === 429 || response.status >= 500;
      const message = `HTTP ${response.status} from ${new URL(url).host}: ${text.slice(0, 400)}`;
      lastError = new Error(message);
      if (!retryable || attempt === retries) throw lastError;
      const retryAfter = Number(response.headers.get('retry-after'));
      await sleep(
        Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : 1000 * 2 ** attempt,
      );
    } catch (error) {
      if (error === lastError) throw error;
      lastError =
        error?.name === 'AbortError'
          ? new Error(`provider request timed out after ${timeoutMs}ms`)
          : error;
      if (attempt === retries) throw lastError;
      await sleep(1000 * 2 ** attempt);
    } finally {
      clearTimeout(timer);
    }
  }
  throw lastError;
}

function openAiTool(tool) {
  const parameters = tool.inputSchema ?? { type: 'object', properties: {} };
  return {
    type: 'function',
    function: {
      name: tool.name,
      description: tool.description ?? '',
      parameters,
    },
  };
}

function anthropicTool(tool) {
  return {
    name: tool.name,
    description: tool.description ?? '',
    input_schema: tool.inputSchema ?? { type: 'object', properties: {} },
  };
}

function openAiMessages(system, transcript) {
  const messages = [];
  if (system) messages.push({ role: 'system', content: system });
  for (const message of transcript) {
    if (message.role === 'user') {
      messages.push({ role: 'user', content: message.text });
    } else if (message.role === 'assistant') {
      if (!message.text && message.toolCalls.length === 0) continue;
      const entry = { role: 'assistant', content: message.text || null };
      if (message.toolCalls.length > 0) {
        entry.tool_calls = message.toolCalls.map((call) => ({
          id: call.id,
          type: 'function',
          function: {
            name: call.name,
            arguments: call.parseError ? '{}' : JSON.stringify(call.args ?? {}),
          },
        }));
      }
      messages.push(entry);
    } else if (message.role === 'tool') {
      for (const result of message.results) {
        messages.push({
          role: 'tool',
          tool_call_id: result.id,
          content: result.isError ? `ERROR: ${result.text}` : result.text,
        });
      }
    }
  }
  return messages;
}

function anthropicMessages(transcript) {
  const messages = [];
  for (const message of transcript) {
    if (message.role === 'user') {
      messages.push({ role: 'user', content: [{ type: 'text', text: message.text }] });
    } else if (message.role === 'assistant') {
      const content = [];
      if (message.text) content.push({ type: 'text', text: message.text });
      for (const call of message.toolCalls) {
        content.push({ type: 'tool_use', id: call.id, name: call.name, input: call.args ?? {} });
      }
      if (content.length > 0) messages.push({ role: 'assistant', content });
    } else if (message.role === 'tool') {
      messages.push({
        role: 'user',
        content: message.results.map((result) => ({
          type: 'tool_result',
          tool_use_id: result.id,
          content: result.text,
          ...(result.isError ? { is_error: true } : {}),
        })),
      });
    }
  }
  return messages;
}

function openAiProvider({ model, apiKey, baseUrl, temperature, timeoutMs }) {
  const url = `${trimBase(baseUrl || DEFAULT_OPENAI_BASE)}/chat/completions`;
  const headers = { 'content-type': 'application/json' };
  // A local OpenAI-compatible server may not need a key; only send one if set.
  if (apiKey) headers.authorization = `Bearer ${apiKey}`;
  return {
    name: `openai:${model}`,
    async complete({ system, transcript, tools }) {
      const data = await postJson(
        url,
        headers,
        {
          model,
          messages: openAiMessages(system, transcript),
          tools: tools.map(openAiTool),
          tool_choice: 'auto',
          temperature,
        },
        { timeoutMs },
      );
      const message = data?.choices?.[0]?.message ?? {};
      const rawCalls = Array.isArray(message.tool_calls) ? message.tool_calls : [];
      const toolCalls = rawCalls.map((call, index) => {
        const parsed = parseArguments(call?.function?.arguments);
        return {
          id: call?.id ?? `call_${index}`,
          name: call?.function?.name ?? '',
          ...parsed,
        };
      });
      return {
        text: typeof message.content === 'string' ? message.content : '',
        toolCalls,
        usage: usageFrom(data?.usage),
      };
    },
  };
}

function anthropicProvider({ model, apiKey, baseUrl, temperature, timeoutMs }) {
  const url = `${trimBase(baseUrl || DEFAULT_ANTHROPIC_BASE)}/v1/messages`;
  return {
    name: `anthropic:${model}`,
    async complete({ system, transcript, tools }) {
      const body = {
        model,
        max_tokens: 4096,
        messages: anthropicMessages(transcript),
        tools: tools.map(anthropicTool),
        temperature,
      };
      if (system) body.system = system;
      const data = await postJson(
        url,
        {
          'x-api-key': apiKey,
          'anthropic-version': '2023-06-01',
          'content-type': 'application/json',
        },
        body,
        { timeoutMs },
      );
      const blocks = Array.isArray(data?.content) ? data.content : [];
      const toolCalls = blocks
        .filter((block) => block?.type === 'tool_use')
        .map((block, index) => ({
          id: block.id ?? `toolu_${index}`,
          name: block.name ?? '',
          args: block.input && typeof block.input === 'object' ? block.input : {},
        }));
      return {
        text: blocks
          .filter((block) => block?.type === 'text')
          .map((block) => block.text ?? '')
          .join('\n'),
        toolCalls,
        usage: usageFrom(data?.usage),
      };
    },
  };
}

/* ---------------------------------- mock --------------------------------- */

function normalize(value) {
  return String(value).trim().replace(/\s+/g, ' ').toLowerCase();
}

function uniqueLabels(task) {
  return [...new Set((task.expectNodes ?? []).map((label) => String(label)))];
}

function mockLayout(labels, direction) {
  const boxes = new Map();
  labels.forEach((label, index) => {
    const right = direction !== 'down';
    boxes.set(label, {
      x: 120 + (right ? index * 220 : 0),
      y: 120 + (right ? 0 : index * 140),
      width: 160,
      height: 72,
    });
  });
  return boxes;
}

/**
 * Deterministic, offline "model" for validating the harness itself.
 *
 * On the diagram surface it writes the expected structure in one call. On the
 * draw surface it writes boxes one at a time and connects them with freehand
 * (unbound) lines — the old failure mode the eval is meant to measure.
 */
function mockProvider() {
  const states = new Map();
  let callSeq = 0;

  return {
    name: 'mock',
    async complete({ tools, context }) {
      const { task, mode, boardId, lastResults = [] } = context;
      const key = `${task.id}:${mode}`;
      let state = states.get(key);
      if (!state) {
        state = { phase: 0, ids: new Map(), done: false };
        states.set(key, state);
      }
      const call = (name, args) => ({ id: `mock_${callSeq++}`, name, args });
      const empty = { text: '', toolCalls: [], usage: usageFrom(null) };

      if (state.done) return empty;
      const names = new Set(tools.map((tool) => tool.name));
      const labels = uniqueLabels(task);
      const direction = task.expectDirection === 'down' ? 'down' : 'right';

      if (state.phase === 0 && mode !== 'draw' && names.has('create_diagram')) {
        state.done = true;
        if (task.mermaid && names.has('import_mermaid')) {
          return { ...empty, toolCalls: [call('import_mermaid', { boardId, mermaid: task.mermaid })] };
        }
        const nodes = labels.map((label) => ({
          label,
          ...(task.shapes?.[label] ? { shape: task.shapes[label] } : {}),
        }));
        const edges = (task.expectEdges ?? []).map(([from, to, label]) => ({
          from,
          to,
          ...(label ? { label } : {}),
        }));
        return {
          ...empty,
          toolCalls: [call('create_diagram', { boardId, nodes, edges, direction })],
        };
      }

      if (state.phase === 0) {
        state.phase = 1;
        const layout = mockLayout(labels, direction);
        return {
          ...empty,
          toolCalls: labels.map((label) => {
            const box = layout.get(label);
            return call('add_rectangle', {
              boardId,
              x: box.x,
              y: box.y,
              width: box.width,
              height: box.height,
              text: label,
            });
          }),
        };
      }

      if (state.phase === 1) {
        for (const result of lastResults) {
          if (result.name !== 'add_rectangle' || result.isError) continue;
          try {
            const element = JSON.parse(result.text);
            if (element?.id) state.ids.set(normalize(result.args?.text ?? ''), element.id);
          } catch {
            /* ignore malformed result */
          }
        }
        state.phase = 2;
        const layout = mockLayout(labels, direction);
        const calls = [];
        for (const [from, to, label] of task.expectEdges ?? []) {
          const a = layout.get(from);
          const b = layout.get(to);
          if (!a || !b) continue;
          const vertical = direction === 'down';
          calls.push(
            call('add_line', {
              boardId,
              fromX: vertical ? a.x + a.width / 2 : a.x + a.width,
              fromY: vertical ? a.y + a.height : a.y + a.height / 2,
              toX: vertical ? b.x + b.width / 2 : b.x,
              toY: vertical ? b.y : b.y + b.height / 2,
              ...(label ? { label } : {}),
            }),
          );
        }
        return { ...empty, toolCalls: calls };
      }

      if (state.phase === 2 && (task.expectGroups ?? []).length > 0 && names.has('group_elements')) {
        state.phase = 3;
        const calls = [];
        for (const group of task.expectGroups) {
          const ids = group.map((label) => state.ids.get(normalize(label))).filter(Boolean);
          if (ids.length > 0) calls.push(call('group_elements', { boardId, ids }));
        }
        if (calls.length > 0) return { ...empty, toolCalls: calls };
      }

      state.done = true;
      return empty;
    },
  };
}

export function createProvider(options) {
  if (options.provider === 'mock') return mockProvider();
  if (options.provider === 'anthropic') return anthropicProvider(options);
  if (options.provider === 'openai') return openAiProvider(options);
  throw new Error(`unknown provider "${options.provider}"`);
}
