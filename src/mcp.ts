#!/usr/bin/env node
/**
 * NCA MCP Server — stdio transport, JSON-RPC 2.0
 * Tools: nca_ask, nca_flow, nca_status, nca_evolve, nca_insights, nca_projects
 *
 * Each tool call is stateless: pass an optional `project` argument to target any
 * indexed project. Resolution priority:
 *   1. `project` arg (registry name/hint or direct path)
 *   2. NCA_DB_PATH env var
 *   3. <cwd>/.nca/nca.db autodetect
 */

import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import * as readline from 'readline';
import { Storage } from './storage.js';
import { resolveAndGetStorage, closeAll, rootFromDbPath } from './db-cache.js';
import { listProjects } from './registry.js';
import { ContextExpander } from './context.js';
import { FlowDetector } from './flow.js';
import { Evolver } from './evolve.js';
import { refreshCodeIndex, searchCode } from './code-index.js';

const PROTOCOL_VERSION = '2024-11-05';
const { version: PKG_VERSION } = require('../package.json') as { version: string };
const SERVER_INFO = { name: 'nca', version: PKG_VERSION };
const freshCode = process.argv.includes('--fresh-code');
const freshCodeTool = {
  name: 'find_code',
  description: 'Refresh the index for the current Git worktree and return compact source locations. Use before broad source search. Verify hits against source and use rg on misses or errors.',
  inputSchema: {
    type: 'object',
    properties: {
      worktree: { type: 'string', description: 'Absolute path to the Git worktree you are working in.' },
      query: { type: 'string', description: 'Symbol name or file path fragment.' },
    },
    required: ['worktree', 'query'],
  },
};

const PROJECT_PARAM = {
  project: {
    type: 'string',
    description: 'Project path or name hint; if omitted, uses NCA_DB_PATH or cwd autodetect.',
  },
};

const TOOLS = [
  {
    name: 'nca_ask',
    description: 'Query the Neural Code Atlas semantic index for nodes matching a search query.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Search query (function name, concept, module, etc.)' },
        ...PROJECT_PARAM,
      },
      required: ['query'],
    },
  },
  {
    name: 'nca_flow',
    description: 'Trace the execution flow starting from a named entry point using BFS.',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Entry point function or method name' },
        ...PROJECT_PARAM,
      },
      required: ['name'],
    },
  },
  {
    name: 'nca_status',
    description: 'Return NCA index status: file count, node count, DB size.',
    inputSchema: {
      type: 'object',
      properties: { ...PROJECT_PARAM },
    },
  },
  {
    name: 'nca_evolve',
    description: 'Run code evolution analysis and return architectural warnings.',
    inputSchema: {
      type: 'object',
      properties: { ...PROJECT_PARAM },
    },
  },
  {
    name: 'nca_insights',
    description: 'Return the top 10 most frequently queried nodes, used to surface hot code paths.',
    inputSchema: {
      type: 'object',
      properties: { ...PROJECT_PARAM },
    },
  },
  {
    name: 'nca_projects',
    description: 'List all indexed projects registered in the NCA registry.',
    inputSchema: {
      type: 'object',
      properties: {},
    },
  },
];

function respond(id: number | string | null, result: unknown): void {
  const msg = JSON.stringify({ jsonrpc: '2.0', id, result });
  process.stdout.write(msg + '\n');
}

function respondError(id: number | string | null, code: number, message: string): void {
  const msg = JSON.stringify({ jsonrpc: '2.0', id, error: { code, message } });
  process.stdout.write(msg + '\n');
}

function toolText(text: string): { content: Array<{ type: string; text: string }> } {
  return { content: [{ type: 'text', text }] };
}

/** Prepend a stale-index warning if the last scan was more than 7 days ago. */
function staleWarning(storage: Storage): string {
  type Row = { latest: number | null };
  const row = (storage.db as import('better-sqlite3').Database)
    .prepare('SELECT MAX(parsed_at) AS latest FROM file_index')
    .get() as Row;
  if (!row?.latest) return '';
  const ageDays = (Math.floor(Date.now() / 1000) - row.latest) / 86400;
  if (ageDays > 7) return `[WARN] Index is ${Math.floor(ageDays)} days old — run: nca scan <project>\n`;
  return '';
}

function handleInitialize(id: number | string | null): void {
  respond(id, {
    protocolVersion: PROTOCOL_VERSION,
    capabilities: { tools: {} },
    serverInfo: SERVER_INFO,
  });
}

function handleToolsList(id: number | string | null): void {
  respond(id, { tools: freshCode ? [freshCodeTool] : TOOLS });
}

function nativePath(input: string): string {
  if (process.platform === 'linux' && /^[a-zA-Z]:[\\/]/.test(input)) {
    return execFileSync('wslpath', ['-a', input], { encoding: 'utf8' }).trim();
  }
  return input;
}

function findFreshCode(id: number | string | null, args: Record<string, unknown>): void {
  const worktree = nativePath(String(args.worktree ?? ''));
  const query = String(args.query ?? '').trim();
  if (!path.isAbsolute(worktree) || !query) throw new Error('Provide an absolute worktree path and a symbol or path query.');
  const root = fs.realpathSync(worktree);
  const marker = path.join(root, '.git');
  if (!fs.existsSync(marker)) throw new Error('Use the root of the current Git worktree.');
  const allowedRemote = process.env.NCA_FRESH_REMOTE;
  if (allowedRemote) {
    const metadata = fs.statSync(marker).isDirectory() ? marker : path.resolve(root, nativePath(
      fs.readFileSync(marker, 'utf8').trim().replace(/^gitdir: /, ''),
    ));
    const commonFile = path.join(metadata, 'commondir');
    const common = fs.existsSync(commonFile)
      ? path.resolve(metadata, nativePath(fs.readFileSync(commonFile, 'utf8').trim()))
      : metadata;
    const origin = execFileSync('git', ['config', '--file', path.join(common, 'config'), '--get', 'remote.origin.url'], {
      encoding: 'utf8',
    }).trim();
    if (origin !== allowedRemote) throw new Error('This MCP server is configured for a different Git remote.');
  }
  const storage = new Storage(path.join(root, '.nca', 'codex.db'));
  try {
    const result = storage.db.transaction(() => {
      refreshCodeIndex(storage, root);
      const nodes = searchCode(storage, query, true);
      return {
        nodes: nodes.map(({ name, file, line }) => ({ name, file: path.relative(root, file).split(path.sep).join('/'), line })),
        skippedFiles: storage.getUnindexedFiles().length,
      };
    }).immediate();
    respond(id, toolText(JSON.stringify(result)));
  } finally {
    storage.close();
  }
}

// ─── Per-tool handlers ────────────────────────────────────────────────────────

type StorageHandler = (
  id: number | string | null,
  args: Record<string, unknown>,
  ts: number,
  storage: Storage,
  warning: string
) => void;

type StorageToolName = 'nca_ask' | 'nca_flow' | 'nca_status' | 'nca_evolve' | 'nca_insights';

function toolProjects(id: number | string | null, ts: number): void {
  const projects = listProjects();
  if (projects.length === 0) {
    respond(id, toolText("No indexed projects found. Run 'nca scan <path>'"));
    return;
  }
  const nowSec = Math.floor(Date.now() / 1000);
  const lines = [`NCA|projects|t:${ts}`, '[PROJECTS]'];
  for (const p of projects) {
    const ageDays = Math.floor((nowSec - p.registeredAt) / 86400);
    const exists = p.dbExists ? 'db:ok' : 'db:missing';
    lines.push(`${p.name} | ${p.root} | ${exists} | registered:${ageDays}d ago`);
  }
  respond(id, toolText(lines.join('\n')));
}

function toolAsk(
  id: number | string | null,
  args: Record<string, unknown>,
  ts: number,
  storage: Storage,
  warning: string
): void {
  const query = String(args.query ?? '');
  const ctx = new ContextExpander(storage);
  let nodes = storage.search(query);

  // Log query and score boosts only for symbol hits
  const matchedIds = nodes.filter(n => n.id !== undefined).map(n => n.id as number);
  storage.logQuery(query, matchedIds);
  storage.updateNodeScores(matchedIds);

  // Path fallback: if no symbols matched, try file-path substring match
  let pathFallback = false;
  if (nodes.length === 0) {
    nodes = storage.searchByPath(query);
    pathFallback = nodes.length > 0;
  }

  // Skip the global flow dump entirely when there's nothing to anchor it to —
  // getAllFlows() is query-independent, so on a true miss it just pads the
  // response with unrelated noise dressed up as a substantive answer.
  const flows = nodes.length > 0 ? storage.getAllFlows() : [];
  const warnings = storage.getWarnings();
  const notes = storage.searchNotes(query);
  const result = ctx.formatFull({ query, nodes, timestamp: ts }, flows, warnings, notes, pathFallback);
  respond(id, toolText(warning + result));
}

function toolFlow(
  id: number | string | null,
  args: Record<string, unknown>,
  ts: number,
  storage: Storage,
  warning: string
): void {
  const flowName = String(args.name ?? '');
  const detector = new FlowDetector(storage);
  const result = detector.detect(flowName);
  storage.upsertFlow({ name: flowName, steps: result.steps });
  const lines: string[] = [
    `NCA|flow:${flowName}|t:${ts}`,
    '[F]',
    detector.formatFlow(result),
  ];
  respond(id, toolText(warning + lines.join('\n')));
}

function toolStatus(
  id: number | string | null,
  args: Record<string, unknown>,
  ts: number,
  storage: Storage,
  warning: string
): void {
  const stats = storage.stats();
  const lines = [
    `NCA|status|t:${ts}`,
    `files:${stats.files}|nodes:${stats.nodes}|flows:${stats.flows}|warnings:${stats.warnings}`,
    `db:${storage.dbPath}|size:${stats.dbSize}`,
  ];
  respond(id, toolText(warning + lines.join('\n')));
}

function toolEvolve(
  id: number | string | null,
  args: Record<string, unknown>,
  ts: number,
  storage: Storage,
  warning: string
): void {
  const root = rootFromDbPath(storage.dbPath);
  const evolver = new Evolver(storage);
  const result = evolver.analyze(root);
  respond(id, toolText(warning + result.summary));
}

function toolInsights(
  id: number | string | null,
  args: Record<string, unknown>,
  ts: number,
  storage: Storage,
  warning: string
): void {
  const insights = storage.topInsights();
  const lines = [`NCA|insights|t:${ts}`, '[HOT]'];
  for (const i of insights) {
    lines.push(`${i.name}|q:${i.query_count}|boost:${i.score_boost.toFixed(2)}|f:${i.file}`);
  }
  if (insights.length === 0) lines.push('(no data yet)');
  respond(id, toolText(warning + lines.join('\n')));
}

const STORAGE_HANDLERS: Record<StorageToolName, StorageHandler> = {
  nca_ask: toolAsk,
  nca_flow: toolFlow,
  nca_status: toolStatus,
  nca_evolve: toolEvolve,
  nca_insights: toolInsights,
};

// ─── Dispatch ─────────────────────────────────────────────────────────────────

function handleToolCall(id: number | string | null, name: string, args: Record<string, unknown>): void {
  try {
    if (freshCode) {
      if (name !== freshCodeTool.name) {
        respondError(id, -32601, `Unknown tool: ${name}`);
        return;
      }
      findFreshCode(id, args);
      return;
    }
    const ts = Date.now();

    if (name === 'nca_projects') {
      toolProjects(id, ts);
      return;
    }

    const handler = STORAGE_HANDLERS[name as StorageToolName];
    if (!handler) {
      respondError(id, -32601, `Unknown tool: ${name}`);
      return;
    }

    const storage = resolveAndGetStorage(args.project ? String(args.project) : undefined);
    handler(id, args, ts, storage, staleWarning(storage));
  } catch (err) {
    respondError(id, -32603, `Tool execution error: ${(err as Error).message}`);
  }
}

function handleMessage(raw: string): void {
  let msg: any;
  try {
    msg = JSON.parse(raw);
  } catch {
    respondError(null, -32700, 'Parse error');
    return;
  }

  const { id, method, params } = msg;

  if (method === 'initialize') {
    handleInitialize(id);
    return;
  }

  if (method === 'notifications/initialized') {
    return;
  }

  if (method === 'ping') {
    respond(id, {});
    return;
  }

  if (method === 'tools/list') {
    handleToolsList(id);
    return;
  }

  if (method === 'tools/call') {
    const toolName = params?.name ?? '';
    const toolArgs = params?.arguments ?? {};
    handleToolCall(id, toolName, toolArgs);
    return;
  }

  respondError(id, -32601, `Method not found: ${method}`);
}

function main(): void {
  const rl = readline.createInterface({
    input: process.stdin,
    output: undefined,
    terminal: false,
  });

  let buffer = '';

  rl.on('line', (line: string) => {
    buffer += line;
    try {
      handleMessage(buffer);
      buffer = '';
    } catch {
      buffer = '';
    }
  });

  rl.on('close', () => {
    closeAll();
    process.exit(0);
  });

  process.on('SIGINT', () => {
    closeAll();
    process.exit(0);
  });
}

main();
