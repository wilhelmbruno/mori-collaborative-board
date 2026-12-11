#!/usr/bin/env node
/**
 * MCP eval harness: drive a model against the Mori MCP adapter and score the
 * board the server actually stored.
 *
 * The harness spawns its own throwaway Mori server (dev auth, temp SQLite) and
 * never touches a live instance. Each task gets a fresh board and a
 * board-scoped API token, so tasks cannot contaminate each other.
 *
 * Run:
 *   node mcp/eval/run.mjs --mode diagram --model gpt-4o-mini
 *   node mcp/eval/run.mjs --mode both --model claude-3-5-haiku-latest
 *   node mcp/eval/run.mjs --mode both --provider mock   # offline self-test
 *
 * Keys come from OPENAI_API_KEY / ANTHROPIC_API_KEY (or --base-url for a local
 * OpenAI-compatible server). They are never written to disk or printed.
 */

import { spawn } from 'node:child_process';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { createProvider, DEFAULT_ANTHROPIC_BASE, DEFAULT_OPENAI_BASE } from './models.mjs';
import { elementBounds, elementLabel, scoreBoard } from './score.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const repo = resolve(here, '../..');
const serverDir = join(repo, 'server');
const binary = join(serverDir, 'target', 'debug', 'mori-server');
const adapter = join(repo, 'mcp', 'dist', 'index.js');
const clientDist = join(repo, 'client', 'dist');
const tasksPath = join(here, 'tasks.json');
const resultsDir = join(here, 'results');

const DEFAULT_PORT = 3997;
const PROTOCOL_VERSION = '2025-11-25';

function messageOf(error) {
  return error instanceof Error ? error.message : String(error);
}

function sleep(ms) {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
}

function sanitize(value) {
  return String(value)
    .replace(/[^a-zA-Z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

/** Child processes get the Mori environment, never the model credentials. */
function childEnv(extra) {
  const env = { ...process.env, ...extra };
  delete env.OPENAI_API_KEY;
  delete env.ANTHROPIC_API_KEY;
  delete env.OPENAI_BASE_URL;
  delete env.ANTHROPIC_BASE_URL;
  return env;
}

/* ---------------------------------- CLI ---------------------------------- */

function usage() {
  return `Mori MCP eval harness

Usage:
  node mcp/eval/run.mjs --model <id> [options]

Required:
  --model <id>            Provider model id (not needed with --provider mock)

Options:
  --provider <name>       openai | anthropic | mock (default: infer from model)
  --mode <surface>        diagram | draw | both (default: diagram)
  --tasks <ids>           Comma-separated task ids (default: all)
  --base-url <url>        OpenAI-compatible or Anthropic base URL
  --temperature <n>       Sampling temperature (default: 0)
  --max-turns <n>         Hard turn cap per task (default: 20)
  --port <n>              Throwaway server port (default: ${DEFAULT_PORT})
  --out <path>            JSONL output path (default: mcp/eval/results/...)
  --timeout <ms>          Provider request timeout (default: 120000)
  --verbose               Echo adapter/server diagnostics
  --keep-server           Leave the throwaway server's temp dir behind
  -h, --help              Show this help

Environment:
  OPENAI_API_KEY / ANTHROPIC_API_KEY   Provider credentials (never logged)

Examples:
  node mcp/eval/run.mjs --mode both --model gpt-4o-mini
  node mcp/eval/run.mjs --mode both --model claude-3-5-haiku-latest
  node mcp/eval/run.mjs --mode both --provider mock

The mock provider is a deterministic self-test, not a model: it proves the
harness and scoring work without network access. Do not report its numbers as
model results.
`;
}

function parseArgs(argv) {
  const options = {
    mode: 'diagram',
    temperature: 0,
    maxTurns: 20,
    port: DEFAULT_PORT,
    timeout: 120_000,
    verbose: false,
    keepServer: false,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const next = () => {
      index += 1;
      if (index >= argv.length) throw new Error(`${arg} needs a value`);
      return argv[index];
    };
    switch (arg) {
      case '--model':
        options.model = next();
        break;
      case '--provider':
        options.provider = next();
        break;
      case '--mode':
        options.mode = next();
        break;
      case '--tasks':
        options.tasks = next().split(',').map((id) => id.trim()).filter(Boolean);
        break;
      case '--base-url':
        options.baseUrl = next();
        break;
      case '--temperature':
        options.temperature = Number(next());
        break;
      case '--max-turns':
        options.maxTurns = Number(next());
        break;
      case '--port':
        options.port = Number(next());
        break;
      case '--out':
        options.out = next();
        break;
      case '--timeout':
        options.timeout = Number(next());
        break;
      case '--verbose':
        options.verbose = true;
        break;
      case '--keep-server':
        options.keepServer = true;
        break;
      case '-h':
      case '--help':
        console.log(usage());
        process.exit(0);
        break;
      default:
        throw new Error(`unknown option: ${arg}\n\n${usage()}`);
    }
  }
  if (!['diagram', 'draw', 'both'].includes(options.mode)) {
    throw new Error(`--mode must be diagram, draw, or both (got "${options.mode}")`);
  }
  if (options.provider === 'mock') {
    options.model = options.model ?? 'mock';
  } else if (!options.model) {
    throw new Error('--model is required (or pass --provider mock)');
  }
  if (!Number.isFinite(options.temperature)) throw new Error('--temperature must be a number');
  if (!Number.isInteger(options.maxTurns) || options.maxTurns < 1) {
    throw new Error('--max-turns must be a positive integer');
  }
  if (!Number.isInteger(options.port) || options.port < 1 || options.port > 65535) {
    throw new Error('--port must be a valid TCP port');
  }
  return options;
}

/* ------------------------------- transport ------------------------------- */

async function requestJson(base, path, { method = 'GET', token, body } = {}) {
  const headers = {};
  if (token) headers.authorization = `Bearer ${token}`;
  if (body !== undefined) headers['content-type'] = 'application/json';
  const response = await fetch(new URL(path, base), {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  if (!response.ok) {
    throw new Error(`${method} ${path} failed: ${response.status}${text ? ` — ${text.trim()}` : ''}`);
  }
  return text ? JSON.parse(text) : null;
}

function startServer({ port, dir, verbose }) {
  const logs = [];
  const proc = spawn(binary, [], {
    cwd: dir,
    env: childEnv({
      MORI_AUTH_MODE: 'dev',
      MORI_ENV: 'eval',
      MORI_DATABASE_URL: 'sqlite://mori-eval.db',
      MORI_BIND: `127.0.0.1:${port}`,
      MORI_PUBLIC_URL: `http://127.0.0.1:${port}`,
      MORI_STATIC_DIR: clientDist,
      RUST_LOG: 'warn',
    }),
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  const collect = (chunk) => {
    for (const line of chunk.toString().split('\n')) {
      if (!line.trim()) continue;
      logs.push(line);
      if (logs.length > 80) logs.shift();
      if (verbose) process.stderr.write(`[server] ${line}\n`);
    }
  };
  proc.stdout.on('data', collect);
  proc.stderr.on('data', collect);

  return {
    proc,
    logs,
    async stop() {
      if (proc.exitCode !== null || proc.signalCode !== null) return;
      proc.kill('SIGTERM');
      await new Promise((resolvePromise) => {
        const timer = setTimeout(() => {
          if (proc.exitCode === null && proc.signalCode === null) proc.kill('SIGKILL');
          resolvePromise();
        }, 3000);
        proc.once('exit', () => {
          clearTimeout(timer);
          resolvePromise();
        });
      });
    },
  };
}

async function waitForHealth(base, server) {
  for (let attempt = 0; attempt < 150; attempt += 1) {
    if (server.proc.exitCode !== null) {
      throw new Error(
        `throwaway server exited (${server.proc.exitCode}):\n${server.logs.slice(-12).join('\n')}`,
      );
    }
    try {
      const response = await fetch(`${base}/healthz`, { signal: AbortSignal.timeout(500) });
      if (response.ok) return;
    } catch {
      /* not up yet */
    }
    await sleep(100);
  }
  throw new Error(
    `throwaway server did not become healthy on ${base}:\n${server.logs.slice(-12).join('\n')}`,
  );
}

/** Spawn the compiled MCP adapter and speak newline-delimited JSON-RPC. */
class McpClient {
  constructor(env, { verbose }) {
    this.verbose = verbose;
    this.logs = [];
    this.pending = new Map();
    this.nextId = 1;
    this.buffer = '';
    this.proc = spawn(process.execPath, [adapter], {
      env: childEnv(env),
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.proc.stdout.setEncoding('utf8');
    this.proc.stdout.on('data', (chunk) => this.receive(chunk));
    this.proc.stderr.setEncoding('utf8');
    this.proc.stderr.on('data', (chunk) => {
      for (const line of chunk.split('\n')) {
        if (!line.trim()) continue;
        this.logs.push(line);
        if (this.logs.length > 80) this.logs.shift();
        if (this.verbose) process.stderr.write(`[mcp] ${line}\n`);
      }
    });
    this.proc.on('exit', (code) => {
      const error = new Error(`mori-mcp exited (${code})`);
      for (const waiter of this.pending.values()) waiter.reject(error);
      this.pending.clear();
    });
  }

  receive(chunk) {
    this.buffer += chunk;
    for (;;) {
      const index = this.buffer.indexOf('\n');
      if (index < 0) break;
      const line = this.buffer.slice(0, index).trim();
      this.buffer = this.buffer.slice(index + 1);
      if (!line) continue;
      let payload;
      try {
        payload = JSON.parse(line);
      } catch {
        if (this.verbose) process.stderr.write(`[mcp] non-JSON: ${line.slice(0, 200)}\n`);
        continue;
      }
      if (payload.id != null && this.pending.has(payload.id)) {
        const waiter = this.pending.get(payload.id);
        this.pending.delete(payload.id);
        if (payload.error) waiter.reject(new Error(JSON.stringify(payload.error)));
        else waiter.resolve(payload.result);
      }
    }
  }

  send(method, params) {
    if (this.proc.exitCode !== null) {
      return Promise.reject(new Error(`mori-mcp is not running: ${this.logs.slice(-6).join(' | ')}`));
    }
    const id = this.nextId;
    this.nextId += 1;
    const message = { jsonrpc: '2.0', id, method, ...(params === undefined ? {} : { params }) };
    this.proc.stdin.write(`${JSON.stringify(message)}\n`);
    return new Promise((resolvePromise, reject) => {
      const timer = setTimeout(() => {
        if (this.pending.delete(id)) reject(new Error(`timed out waiting for ${method}`));
      }, 120_000);
      this.pending.set(id, {
        resolve: (value) => {
          clearTimeout(timer);
          resolvePromise(value);
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
      });
    });
  }

  notify(method, params) {
    if (this.proc.exitCode !== null) return;
    const message = { jsonrpc: '2.0', method, ...(params === undefined ? {} : { params }) };
    this.proc.stdin.write(`${JSON.stringify(message)}\n`);
  }

  async initialize() {
    const result = await this.send('initialize', {
      protocolVersion: PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: 'mori-eval', version: '0.1.0' },
    });
    this.notify('notifications/initialized');
    return result;
  }

  async listTools() {
    const tools = [];
    let cursor;
    for (let page = 0; page < 20; page += 1) {
      const result = await this.send('tools/list', cursor ? { cursor } : {});
      tools.push(...(result?.tools ?? []));
      cursor = result?.nextCursor;
      if (!cursor) break;
    }
    return tools;
  }

  async callTool(name, args) {
    const result = await this.send('tools/call', { name, arguments: args ?? {} });
    const text = Array.isArray(result?.content)
      ? result.content
          .filter((item) => item?.type === 'text')
          .map((item) => item.text)
          .join('\n')
      : '';
    return { isError: Boolean(result?.isError), text };
  }

  async close() {
    try {
      this.proc.stdin.end();
    } catch {
      /* already closed */
    }
    await new Promise((resolvePromise) => {
      if (this.proc.exitCode !== null) {
        resolvePromise();
        return;
      }
      const timer = setTimeout(() => {
        if (this.proc.exitCode === null) this.proc.kill('SIGKILL');
        resolvePromise();
      }, 1000);
      this.proc.once('exit', () => {
        clearTimeout(timer);
        resolvePromise();
      });
    });
  }
}

/* ------------------------------- fixtures -------------------------------- */

async function createBoard(base, task) {
  const board = await requestJson(base, '/api/boards', {
    method: 'POST',
    body: { title: `MCP eval — ${task.id}` },
  });
  if (!board?.id) throw new Error(`could not create a board for task "${task.id}"`);
  return board;
}

async function createToken(base, boardId) {
  const token = await requestJson(base, '/api/tokens', {
    method: 'POST',
    body: { name: 'mori-eval', boardId, expiresInDays: 1 },
  });
  if (!token?.token?.startsWith('mori_pat_')) {
    throw new Error(`could not mint a board-scoped token for board ${boardId}`);
  }
  return token.token;
}

async function seedBoard(base, token, boardId, seed) {
  if (!seed || seed.length === 0) return [];
  // Reuse the adapter's own client/builders so seeded content is native JSON.
  const [{ MoriClient }, shapes] = await Promise.all([
    import('../dist/moriClient.js'),
    import('../dist/elements.js'),
  ]);
  const client = new MoriClient({ baseUrl: base, token, defaultBoardId: boardId });
  const ids = [];
  try {
    for (const item of seed) {
      const element = shapes.rectangle(item);
      await client.edit(boardId, { op: 'upsert_element', element });
      ids.push(element.id);
    }
  } finally {
    client.close();
  }
  return ids;
}

async function fetchBoard(base, token, boardId) {
  return requestJson(base, `/api/boards/${encodeURIComponent(boardId)}`, { token });
}

/* --------------------------------- loop ---------------------------------- */

function providerTools(tools) {
  return tools.map((tool) => ({
    name: tool.name,
    description: tool.description ?? '',
    inputSchema: tool.inputSchema ?? { type: 'object', properties: {} },
  }));
}

async function runTask({ task, mode, base, provider, options }) {
  const started = Date.now();
  const prompts = task.prompts ?? (task.prompt ? [task.prompt] : []);
  if (prompts.length === 0) throw new Error(`task "${task.id}" has no prompts`);

  // Board/token failures are infrastructure errors: fail the whole run loudly.
  const board = await createBoard(base, task);
  const token = await createToken(base, board.id);
  const seedIds = await seedBoard(base, token, board.id, task.seed);

  const mcp = new McpClient(
    {
      MORI_URL: base,
      MORI_API_TOKEN: token,
      MORI_BOARD_ID: board.id,
      MORI_MCP_MODE: mode,
    },
    { verbose: options.verbose },
  );

  const metrics = {
    turns: 0,
    toolCalls: 0,
    tokens: 0,
    firstValidTurn: null,
    toolErrors: [],
    transportErrors: [],
    toolSequence: [],
    aborted: false,
  };
  const transcript = [];
  let init;
  let tools;
  let finalBoard;
  let finalScore;

  try {
    init = await mcp.initialize();
    tools = providerTools(await mcp.listTools());
    const system = init?.instructions ?? '';
    const maxTurns = Math.min(task.maxTurns ?? options.maxTurns, options.maxTurns);
    let lastResults = [];

    for (let promptIndex = 0; promptIndex < prompts.length; promptIndex += 1) {
      transcript.push({ role: 'user', text: prompts[promptIndex] });

      for (;;) {
        if (metrics.turns >= maxTurns) {
          metrics.aborted = true;
          break;
        }

        const response = await provider.complete({
          system,
          transcript,
          tools,
          context: {
            task,
            mode,
            boardId: board.id,
            promptIndex,
            turn: metrics.turns + 1,
            lastResults,
          },
        });

        metrics.turns += 1;
        metrics.tokens += response.usage?.totalTokens ?? 0;
        const calls = response.toolCalls ?? [];
        transcript.push({ role: 'assistant', text: response.text ?? '', toolCalls: calls });

        const results = [];
        for (const call of calls) {
          metrics.toolCalls += 1;
          metrics.toolSequence.push(call.name);
          let result;
          if (call.parseError) {
            result = { isError: true, text: `could not use the tool call: ${call.parseError}` };
          } else {
            try {
              result = await mcp.callTool(call.name, call.args);
            } catch (error) {
              const text = `transport error: ${messageOf(error)}`;
              result = { isError: true, text };
              metrics.transportErrors.push(`${call.name}: ${messageOf(error)}`);
            }
          }
          if (result.isError) {
            metrics.toolErrors.push(`${call.name}: ${result.text.slice(0, 400)}`);
          }
          results.push({
            id: call.id,
            name: call.name,
            args: call.args,
            text: result.text,
            isError: result.isError,
          });
        }
        lastResults = results;
        if (results.length > 0) transcript.push({ role: 'tool', results });

        const current = await fetchBoard(base, token, board.id);
        const scored = scoreBoard(current, task, { seedIds });
        if (scored.pass && metrics.firstValidTurn === null) metrics.firstValidTurn = metrics.turns;

        if (calls.length === 0) break;
      }
      if (metrics.aborted) break;
    }

    const finalBoardNow = await fetchBoard(base, token, board.id);
    finalBoard = finalBoardNow;
    finalScore = scoreBoard(finalBoardNow, task, { seedIds });
  } finally {
    await mcp.close();
  }

  const lastError =
    metrics.transportErrors.at(-1) ?? metrics.toolErrors.at(-1) ?? null;

  const diagnostics = finalScore.pass
    ? undefined
    : {
        elements: (finalBoard?.elements ?? []).slice(0, 50).map((element) => ({
          id: element.id,
          type: element.type,
          label: elementLabel(element),
          groupId: element.groupId ?? null,
          startBinding: element.startBinding?.elementId ?? null,
          endBinding: element.endBinding?.elementId ?? null,
          bounds: elementBounds(element),
        })),
      };

  return {
    type: 'task',
    mode,
    model: options.modelLabel,
    task: task.id,
    title: task.title ?? task.id,
    promptCount: prompts.length,
    status: finalScore.pass ? 'pass' : 'fail',
    success: finalScore.pass,
    firstValidTurn: metrics.firstValidTurn,
    turns: metrics.turns,
    toolCalls: metrics.toolCalls,
    toolSequence: metrics.toolSequence,
    tokens: metrics.tokens,
    wallMs: Date.now() - started,
    aborted: metrics.aborted,
    lastError,
    toolErrors: metrics.toolErrors.slice(0, 5),
    failures: finalScore.failures,
    checks: finalScore.checks,
    stats: finalScore.stats,
    transportErrors: metrics.transportErrors.slice(0, 3),
    ...(diagnostics ? { diagnostics } : {}),
  };
}

/* -------------------------------- reporting ------------------------------ */

function summarize(results) {
  const total = results.length;
  const mean = (select) =>
    total === 0 ? 0 : results.reduce((sum, result) => sum + select(result), 0) / total;
  return {
    total,
    passed: results.filter((result) => result.success).length,
    // "First attempt" allows one discovery turn (e.g. list_boards) on top of
    // one assistant turn per prompt; a repair turn trips it.
    firstAttempt: results.filter(
      (result) =>
        result.firstValidTurn !== null &&
        result.firstValidTurn <= (result.promptCount ?? 1) + 1,
    ).length,
    meanTurns: mean((result) => result.turns),
    meanToolCalls: mean((result) => result.toolCalls),
    meanTokens: mean((result) => result.tokens),
    unboundEdges: results.reduce((sum, result) => sum + (result.stats?.unboundEdges ?? 0), 0),
    meanWallMs: mean((result) => result.wallMs),
  };
}

function printTask(result) {
  const state = result.success ? 'PASS' : 'FAIL';
  const first = result.firstValidTurn === null ? '—' : String(result.firstValidTurn);
  console.log(
    `${result.mode.padEnd(7)} ${result.task.padEnd(20)} ${state}  turn=${first.padEnd(3)} ` +
      `calls=${String(result.toolCalls).padEnd(3)} tokens=${String(result.tokens).padEnd(6)} ` +
      `${(result.wallMs / 1000).toFixed(1)}s`,
  );
  if (!result.success && result.failures.length > 0) {
    console.log(`        ${result.failures.slice(0, 4).join('; ')}`);
  }
  if (result.lastError && !result.success) {
    console.log(`        last error: ${result.lastError.replace(/\s+/g, ' ').slice(0, 240)}`);
  }
}

function printSummary(summaries) {
  console.log('');
  console.log('| surface | passed | valid at first attempt | mean turns | mean tool calls | mean tokens | unbound edges |');
  console.log('|---|---|---|---|---|---|---|');
  for (const [mode, summary] of summaries) {
    console.log(
      `| ${mode} | ${summary.passed}/${summary.total} | ${summary.firstAttempt}/${summary.total} | ` +
        `${summary.meanTurns.toFixed(1)} | ${summary.meanToolCalls.toFixed(1)} | ` +
        `${Math.round(summary.meanTokens)} | ${summary.unboundEdges} |`,
    );
  }
  if (summaries.length === 2) {
    const [a, b] = summaries;
    const deltaTurns = b[1].meanTurns - a[1].meanTurns;
    const deltaTokens = b[1].meanTokens - a[1].meanTokens;
    console.log('');
    console.log(
      `${a[0]} → ${b[0]}: ` +
        `${deltaTurns >= 0 ? '+' : ''}${deltaTurns.toFixed(1)} mean turns, ` +
        `${deltaTokens >= 0 ? '+' : ''}${Math.round(deltaTokens)} mean tokens.`,
    );
  }
}

function outputPath(options, mode, stamp) {
  const model = sanitize(options.modelLabel);
  if (options.out) {
    if (options.mode !== 'both') return resolve(options.out);
    const base = options.out.endsWith('.jsonl') ? options.out.slice(0, -'.jsonl'.length) : options.out;
    return resolve(`${base}-${mode}.jsonl`);
  }
  return join(resultsDir, `${stamp}-${model}-${mode}.jsonl`);
}

/* --------------------------------- main ---------------------------------- */

async function main() {
  const options = parseArgs(process.argv.slice(2));

  if (!existsSync(binary)) {
    throw new Error(`server binary not found: ${binary}\nBuild it first: (cd server && cargo build)`);
  }
  if (!existsSync(adapter)) {
    throw new Error(`MCP adapter not built: ${adapter}\nBuild it first: (cd mcp && npm run build)`);
  }

  const allTasks = JSON.parse(readFileSync(tasksPath, 'utf8'));
  const tasks =
    options.tasks && options.tasks.length > 0
      ? allTasks.filter((task) => options.tasks.includes(task.id))
      : allTasks;
  if (tasks.length === 0) {
    throw new Error(`no tasks matched ${JSON.stringify(options.tasks)} in ${tasksPath}`);
  }
  for (const task of tasks) {
    if (
      !Array.isArray(task.expectNodes) ||
      (task.expectEdges !== undefined && !Array.isArray(task.expectEdges))
    ) {
      throw new Error(`task "${task.id}" needs an expectNodes array (and expectEdges if present)`);
    }
  }

  const providerName =
    options.provider ?? (/^claude/i.test(options.model) ? 'anthropic' : 'openai');
  options.modelLabel = providerName === 'mock' ? 'mock' : `${providerName}:${options.model}`;

  if (providerName !== 'mock') {
    const keyName = providerName === 'anthropic' ? 'ANTHROPIC_API_KEY' : 'OPENAI_API_KEY';
    const hasKey = Boolean(process.env[keyName]);
    const baseUrlEnv =
      providerName === 'anthropic' ? process.env.ANTHROPIC_BASE_URL : process.env.OPENAI_BASE_URL;
    // A local OpenAI-compatible server may run without auth; Anthropic always
    // needs a key.
    const localWithoutKey =
      providerName === 'openai' && Boolean(options.baseUrl || baseUrlEnv);
    if (!hasKey && !localWithoutKey) {
      throw new Error(
        `${keyName} is not set. Export it, pass --base-url (or OPENAI_BASE_URL) for a ` +
          'keyless local server, or pass --provider mock to self-test the harness.',
      );
    }
  }

  const providerBaseUrl =
    options.baseUrl ??
    (providerName === 'anthropic'
      ? process.env.ANTHROPIC_BASE_URL ?? DEFAULT_ANTHROPIC_BASE
      : process.env.OPENAI_BASE_URL ?? DEFAULT_OPENAI_BASE);

  const provider = createProvider({
    provider: providerName,
    model: options.model,
    apiKey:
      providerName === 'anthropic'
        ? process.env.ANTHROPIC_API_KEY ?? ''
        : process.env.OPENAI_API_KEY ?? '',
    baseUrl: providerBaseUrl,
    temperature: options.temperature,
    timeoutMs: options.timeout,
  });

  const tempDir = mkdtempSync(join(tmpdir(), 'mori-eval-'));
  const base = `http://127.0.0.1:${options.port}`;
  const server = startServer({ port: options.port, dir: tempDir, verbose: options.verbose });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const modes = options.mode === 'both' ? ['diagram', 'draw'] : [options.mode];
  const summaries = [];
  const files = [];

  try {
    await waitForHealth(base, server);
    if (options.verbose) {
      console.log(`throwaway server ${base} (db ${join(tempDir, 'mori-eval.db')})`);
    }

    for (const mode of modes) {
      const path = outputPath(options, mode, stamp);
      mkdirSync(dirname(path), { recursive: true });
      files.push(path);
      console.log(`\n== ${mode} surface — ${options.modelLabel} — ${tasks.length} tasks ==`);
      const results = [];
      for (const task of tasks) {
        const result = await runTask({ task, mode, base, provider, options });
        results.push(result);
        printTask(result);
        appendFileSync(path, `${JSON.stringify(result)}\n`);
      }
      const summary = summarize(results);
      summaries.push([mode, summary]);
      appendFileSync(path, `${JSON.stringify({ type: 'summary', mode, ...summary })}\n`);
    }

    printSummary(summaries);
    console.log('');
    for (const path of files) console.log(`raw results: ${path}`);
  } finally {
    await server.stop();
    if (!options.keepServer) rmSync(tempDir, { recursive: true, force: true });
    else console.log(`kept server temp dir: ${tempDir}`);
  }
}

main().catch((error) => {
  console.error(`\nmori eval failed: ${messageOf(error)}`);
  process.exit(1);
});
