import { createHash } from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { StringDecoder } from 'string_decoder';
import { classifyNcaAskResult, NcaAskResultClass } from './nca-ask-result-class.js';
import { CodexInputReport, ToolKind, ToolStatus } from './types.js';

type JsonObject = Record<string, unknown>;

interface ActivityLocation {
  id: string;
  timestamp: string;
  cwd: string | null;
  order: number;
}

interface PromptActivity extends ActivityLocation {
  type: 'prompt';
  hash: string;
  length: number;
  origin: 'native' | 'legacy' | 'response';
  turnId?: string;
  hasImage: boolean;
}

interface ToolActivity extends ActivityLocation {
  type: 'tool';
  name: string;
  status: ToolStatus;
  kind?: ToolKind;
  file: string | null;
  resultClass?: NcaAskResultClass;
}

export type CodexActivity = PromptActivity | ToolActivity;

export interface CodexSession {
  id: string;
  cwd: string | null;
  branch: string | null;
  subagent: boolean;
  startedAt: string | null;
  activities: CodexActivity[];
}

export function resolveCodexCorpusPath(corpusHome?: string): string {
  const home = corpusHome
    ? path.join(corpusHome, '.codex')
    : process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
  return path.join(home, 'sessions');
}

function object(value: unknown): JsonObject | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as JsonObject : undefined;
}

function parse(value: string): unknown {
  try {
    return JSON.parse(value);
  } catch {
    return undefined;
  }
}

function string(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function label(value: unknown): string | undefined {
  return typeof value === 'string' && /^[\w./:-]{1,250}$/.test(value) ? value : undefined;
}

function filePath(value: unknown): string | null {
  return typeof value === 'string' && value.trim() && !/[\x00-\x1f]/.test(value) ? value : null;
}

function isoDate(value: unknown): string | null {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T/.test(value)) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

function metadata(record: JsonObject): JsonObject | undefined {
  return object(record.internal_chat_message_metadata_passthrough);
}

function userContent(record: JsonObject): { text: string | undefined; hasImage: boolean } | undefined {
  const info = metadata(record);
  const kinds = info?.content_item_kinds;
  const provenance = info?.content_item_metadata;
  if (!Array.isArray(record.content) || !Array.isArray(kinds) || !Array.isArray(provenance)) return undefined;
  const isUser = (index: number) => object(object(provenance[index])?.provenance)?.type === 'user';
  return {
    text: textParts(record.content.filter((_, index) => kinds[index] === 'user.text' && isUser(index)), 'input_text'),
    hasImage: record.content.some((part, index) =>
      object(part)?.type === 'input_image' && kinds[index] === 'user.image' && isUser(index)),
  };
}

function toolStatus(status: unknown, exitCode?: unknown): ToolStatus {
  if (status === 'failed' || status === 'declined' || (typeof exitCode === 'number' && exitCode !== 0)) return 'failed';
  if (status === 'completed' || exitCode === 0) return 'completed';
  return 'unknown';
}

function mcpName(server: unknown, tool: unknown): string | undefined {
  const serverName = label(server);
  const toolName = label(tool);
  if (!serverName || !toolName) return undefined;
  return `mcp__${serverName.replace(/^mcp__/, '')}__${toolName}`;
}

function textParts(value: unknown, type: string): string | undefined {
  if (!Array.isArray(value)) return undefined;
  const parts: string[] = [];
  for (const rawPart of value) {
    const part = object(rawPart);
    if (part?.type === type && typeof part.text === 'string') parts.push(part.text);
  }
  return parts.length > 0 ? parts.join('\n') : undefined;
}

function mcpFields(name: string, value: unknown, status: ToolStatus): Pick<ToolActivity, 'status' | 'resultClass'> {
  const outer = object(typeof value === 'string' ? parse(value) : value);
  const inner = object(outer?.result) ?? outer;
  const content = inner?.content;
  const error = outer?.error ?? inner?.error;
  if (error || inner?.isError === true || inner?.is_error === true) status = 'failed';
  if (status === 'unknown' && (inner?.isError === false || Array.isArray(content))) status = 'completed';
  const message = string(error) ?? string(object(error)?.message) ?? textParts(content, 'text');
  if (name !== 'mcp__nca__nca_ask' || !message) return { status };
  const response = status === 'failed' ? { error: { message } } : { result: { content: [{ text: message }] } };
  return { status, resultClass: classifyNcaAskResult(response).cls };
}

function prompt(
  text: string | undefined,
  at: ActivityLocation,
  origin: PromptActivity['origin'],
  turnId?: string,
  hasImage = false,
): PromptActivity | undefined {
  if (!text && !hasImage) return undefined;
  const humanText = text ?? '';
  return {
    ...at,
    type: 'prompt',
    hash: createHash('sha256').update(humanText, 'utf8').digest('hex').slice(0, 16),
    length: humanText.length,
    origin,
    turnId,
    hasImage,
  };
}

function isFreshRead(name: string): boolean {
  return name === 'mcp__nca_fresh__find_code' || name === 'nca_fresh.find_code' ||
    (name.startsWith('mcp__') && name.endsWith('__nca_fresh.find_code'));
}

function structuredTool(item: JsonObject, at: ActivityLocation): ToolActivity | undefined {
  if (item.status === 'in_progress') return undefined;
  const status = toolStatus(item.status, item.exit_code);
  const base = { ...at, type: 'tool' as const, status };
  if (item.type === 'CommandExecution' || item.type === 'exec_command_end') {
    const commands = Array.isArray(item.parsed_cmd) ? item.parsed_cmd : [];
    const readOnly = commands.length > 0 &&
      commands.every(c => ['read', 'search', 'list_files'].includes(String(object(c)?.type)));
    const first = object(commands[0]);
    return {
      ...base,
      cwd: filePath(item.cwd) ?? at.cwd,
      name: 'exec_command',
      kind: readOnly ? 'read' : 'shell',
      file: first?.type === 'read' && commands.length === 1 ? filePath(first.path) : null,
    };
  }
  if (item.type === 'FileChange' || item.type === 'patch_apply_end') {
    const files = Object.keys(object(item.changes) ?? {});
    return {
      ...base,
      name: 'apply_patch',
      kind: 'write',
      status: typeof item.success === 'boolean' ? (item.success ? 'completed' : 'failed') : status,
      file: files.length === 1 ? filePath(files[0]) : null,
    };
  }
  if (item.type === 'McpToolCall' || item.type === 'mcp_tool_call_end') {
    const invocation = object(item.invocation) ?? item;
    const name = mcpName(invocation.server, invocation.tool);
    if (!name) return undefined;
    const legacy = object(item.result);
    const result = legacy?.Ok ?? (legacy?.Err !== undefined ? { error: legacy.Err } : item.result);
    return {
      ...base, ...mcpFields(name, result ?? { error: item.error }, status), name,
      kind: isFreshRead(name) ? 'read' : undefined,
      file: null,
    };
  }
  return undefined;
}

interface PendingCall {
  id: string;
  name: string;
  cwd: string | null;
  turnId?: string;
  cellId?: string;
  hasRuntimeItems: boolean;
}

function directCall(record: JsonObject, id: string, cwd: string | null, turnId?: string): PendingCall | undefined {
  const name = label(record.name);
  if (!name) return undefined;
  const namespace = label(record.namespace);
  const qualified = name.startsWith('mcp__') ? name
    : namespace?.startsWith('mcp__') ? mcpName(namespace, name)
    : namespace && namespace !== 'functions' ? `${namespace}.${name}`
    : name === 'exec' ? 'functions.exec'
    : name;
  if (!qualified) return undefined;
  const args = object(typeof record.arguments === 'string' ? parse(record.arguments) : record.arguments);
  return {
    id,
    name: qualified,
    cwd: qualified === 'exec_command' ? filePath(args?.workdir) ?? cwd : cwd,
    turnId,
    cellId: qualified === 'wait' ? label(args?.cell_id) : undefined,
    hasRuntimeItems: false,
  };
}

function directTool(call: PendingCall, output: JsonObject, at: ActivityLocation): ToolActivity | undefined {
  const name = call.name;
  // The wrapper's own result does not prove which nested operations ran.
  if (name === 'functions.exec' && call.hasRuntimeItems) return undefined;
  const result = output.output;
  const resultText = string(result) ?? textParts(result, 'text');
  const base = {
    ...at,
    cwd: call.cwd,
    name,
    type: 'tool' as const,
    status: output.is_error === true ? 'failed' as const : toolStatus(output.status, output.exit_code),
    file: null,
  };
  if (name.startsWith('mcp__') || isFreshRead(name)) {
    return { ...base, ...mcpFields(name, result, base.status), kind: isFreshRead(name) ? 'read' : undefined };
  }
  if (name === 'exec_command' || name === 'shell_command' || name === 'local_shell') {
    // Look only at the runner's header. Command stdout may contain these words.
    const header = /^Chunk ID: [^\r\n]+\r?\nWall time: [^\r\n]+\r?\n([^\r\n]+)/.exec(resultText ?? '')?.[1];
    if (header?.startsWith('Process running with session ID')) return undefined;
    const exit = /^Process exited with code (-?\d+)$/.exec(header ?? '');
    const status = exit && base.status !== 'failed' ? toolStatus(undefined, Number(exit[1])) : base.status;
    return { ...base, kind: 'shell', status };
  }
  if (name === 'apply_patch') {
    const success = resultText?.startsWith('Success. Updated the following files:');
    return { ...base, kind: 'write', status: success && base.status === 'unknown' ? 'completed' : base.status };
  }
  return base;
}

function* linesFromFile(file: string): Generator<{ line: string; terminated: boolean }> {
  const fd = fs.openSync(file, 'r');
  const decoder = new StringDecoder('utf8');
  const chunk = Buffer.allocUnsafe(256 * 1024);
  let remainder = '';
  try {
    let bytesRead: number;
    while ((bytesRead = fs.readSync(fd, chunk)) > 0) {
      const lines = decoder.write(chunk.subarray(0, bytesRead)).split('\n');
      const last = lines.pop()!;
      if (lines.length === 0) {
        remainder += last;
        continue;
      }
      yield { line: remainder + lines[0], terminated: true };
      for (let i = 1; i < lines.length; i++) yield { line: lines[i], terminated: true };
      remainder = last;
    }
    yield { line: remainder + decoder.end(), terminated: false };
  } finally {
    fs.closeSync(fd);
  }
}

function ordinal(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

interface RolloutFile {
  file: string;
  bytes: number;
  headerLine: number;
  session: Omit<CodexSession, 'activities'>;
  pageStart?: number;
}

interface RolloutRow {
  row: JsonObject;
  order: number;
  lineNumber: number;
  recordedOrdinal?: number;
}

function* rolloutRows(
  file: string,
  input: Pick<CodexInputReport, 'malformed_lines' | 'unterminated_malformed_lines'>,
  headerLine = 0,
  start?: number,
  end = Infinity,
): Generator<RolloutRow> {
  let lineNumber = 0;
  for (const { line, terminated } of linesFromFile(file)) {
    lineNumber++;
    const trimmed = line.trim();
    if (!trimmed) continue;
    const row = object(parse(trimmed));
    if (!row) {
      input.malformed_lines++;
      if (!terminated) input.unterminated_malformed_lines++;
      continue;
    }
    if (lineNumber < headerLine) continue;
    const recordedOrdinal = ordinal(row.ordinal);
    if (start !== undefined) {
      if (recordedOrdinal === undefined || recordedOrdinal < start) continue;
      if (recordedOrdinal >= end) break;
    }
    yield { row, recordedOrdinal, lineNumber, order: recordedOrdinal ?? lineNumber };
  }
}

function inspectRollout(file: string, bytes: number, input: CodexInputReport): RolloutFile | 'untimed_exec' | undefined {
  const issues = { malformed_lines: 0, unterminated_malformed_lines: 0 };
  for (const { row, recordedOrdinal, lineNumber } of rolloutRows(file, issues)) {
    if (row.type === 'thread.started' && label(row.thread_id)) return 'untimed_exec';
    const data = object(row.payload);
    if (row.type !== 'session_meta' || !data) continue;
    const id = label(data.id) ?? label(data.session_id);
    const startedAt = isoDate(data.timestamp) ?? isoDate(row.timestamp);
    if (!id || !startedAt) continue;
    const base = object(data.history_base);
    const pageStart = data.history_mode === 'paginated' &&
      ((!base && recordedOrdinal === 0) ||
        (base?.thread_id === id && ordinal(base.end_ordinal_exclusive) === recordedOrdinal))
      ? recordedOrdinal : undefined;
    return {
      file,
      bytes,
      headerLine: lineNumber,
      pageStart,
      session: {
        id,
        cwd: filePath(data.cwd),
        branch: string(object(data.git)?.branch) ?? null,
        subagent: Boolean(object(data.source)?.subagent || string(data.parent_thread_id) || data.agent_path),
        startedAt,
      },
    };
  }
  input.malformed_lines += issues.malformed_lines;
  input.unterminated_malformed_lines += issues.unterminated_malformed_lines;
  return undefined;
}

function readSession(session: RolloutFile['session'], records: Iterable<RolloutRow>): CodexSession {
  let cwd = session.cwd;
  let activeTurnId: string | undefined;
  const turnCwds = new Map<string, string | null>();
  const prompts = new Map<string, PromptActivity>();
  const pending = new Map<string, PendingCall>();
  const wrappers = new Set<PendingCall>();
  const cells = new Map<string, PendingCall>();
  const structured = new Map<string, ToolActivity>();
  const preferredToolIds = new Set<string>();
  const direct = new Map<string, ToolActivity>();
  for (const { row, order } of records) {
    const data = object(row.payload);
    if (!data || row.type === 'session_meta') continue;

    if (row.type === 'turn_context') {
      cwd = filePath(data.cwd) ?? cwd;
      activeTurnId = label(data.turn_id);
      if (activeTurnId) turnCwds.set(activeTurnId, cwd);
      continue;
    }
    if (row.type === 'event_msg' && (data.type === 'task_started' || data.type === 'turn_started')) {
      activeTurnId = label(data.turn_id);
      continue;
    }
    const timestamp = isoDate(row.timestamp);
    if (!timestamp) continue;
    const turnId = label(data.turn_id) ?? label(metadata(data)?.turn_id) ?? activeTurnId;
    const at = { id: `line-${order}`, timestamp, order, cwd: (turnId && turnCwds.get(turnId)) || cwd };

    if (row.type === 'event_msg') {
      const item = data.type === 'item_completed' ? object(data.item) : data;
      if (!item) continue;
      const id = label(item.id) ?? label(item.call_id) ?? at.id;
      if (item.type === 'UserMessage' || item.type === 'user_message') {
        const origin = item.type === 'UserMessage' ? 'native' : 'legacy';
        const hasImage = Array.isArray(item.content) && item.content.some(part => {
          const type = object(part)?.type;
          return type === 'local_image' || type === 'image';
        });
        const event = prompt(textParts(item.content, 'text') ?? string(item.message), { ...at, id }, origin, turnId, hasImage);
        if (event && !prompts.has(`${origin}:${id}`)) prompts.set(`${origin}:${id}`, event);
        continue;
      }
      const event = structuredTool(item, { ...at, id });
      if (event) {
        const preferred = data.type === 'item_completed';
        if (!structured.has(id) || (preferred && !preferredToolIds.has(id))) structured.set(id, event);
        if (preferred) preferredToolIds.add(id);
        // A direct call with the same ID already accounts for this runtime item.
        if (!pending.has(id) && wrappers.size > 0) {
          const matching = [...wrappers].filter(wrapper => wrapper.turnId === turnId);
          if (matching.length === 1) matching[0].hasRuntimeItems = true;
        }
      }
      continue;
    }
    if (row.type !== 'response_item') continue;

    if (data.type === 'message' && data.role === 'user') {
      const content = userContent(data);
      const event = content && prompt(content.text, { ...at, id: label(data.id) ?? at.id }, 'response', turnId, content.hasImage);
      if (event && !prompts.has(`response:${event.id}`)) prompts.set(`response:${event.id}`, event);
      continue;
    }
    const id = label(data.call_id);
    if (!id) continue;
    if (data.type === 'function_call' || data.type === 'custom_tool_call') {
      const call = directCall(data, id, at.cwd, turnId);
      if (!call) continue;
      // functions.wait is a poll of a running exec cell, not a second tool action.
      if (call.name === 'wait' && call.cellId) {
        const owner = cells.get(call.cellId);
        if (owner) pending.set(id, owner);
        continue;
      }
      const previous = pending.get(id);
      if (previous) wrappers.delete(previous);
      pending.set(id, call);
      if (call.name === 'functions.exec') wrappers.add(call);
    } else if (data.type === 'function_call_output' || data.type === 'custom_tool_call_output') {
      const call = pending.get(id);
      if (!call) continue;
      pending.delete(id);
      if (call.name === 'functions.exec') {
        const result = string(data.output) ?? textParts(data.output, 'text');
        const yielded = /^Script running with cell ID ([\w:-]+)\r?(?:\n|$)/.exec(result ?? '')?.[1];
        if (call.cellId) cells.delete(call.cellId);
        if (yielded) {
          call.cellId = yielded;
          cells.set(yielded, call);
          continue;
        }
      }
      wrappers.delete(call);
      const event = directTool(call, data, { ...at, id: call.id });
      if (event && !direct.has(call.id)) direct.set(call.id, event);
    }
  }

  const activities = [
    ...prompts.values(),
    ...structured.values(),
    ...[...direct.values()].filter(event => !structured.has(event.id)),
  ].sort((a, b) => a.order - b.order);
  return { ...session, activities };
}

function readSessionFiles(files: RolloutFile[], input: CodexInputReport): CodexSession {
  const pages = new Map<number, RolloutFile>();
  for (const file of files) {
    if (file.pageStart === undefined) continue;
    const previous = pages.get(file.pageStart);
    if (!previous || file.bytes > previous.bytes) pages.set(file.pageStart, file);
  }
  if (pages.size < 2) {
    let largest: CodexSession | undefined;
    for (const file of files) {
      const session = withReadableFile(input, () => readSession(file.session, rolloutRows(file.file, input, file.headerLine)));
      if (session && (!largest || session.activities.length > largest.activities.length)) largest = session;
    }
    return largest ?? { ...files[0].session, activities: [] };
  }

  const orderedStarts = [...pages.keys()].sort((a, b) => a - b);
  function* orderedRows() {
    for (let i = 0; i < orderedStarts.length; i++) {
      const start = orderedStarts[i];
      const page = pages.get(start)!;
      yield* rolloutRows(page.file, input, page.headerLine, start, orderedStarts[i + 1]);
    }
  }
  const session = pages.get(orderedStarts[0])!.session;
  return withReadableFile(input, () => readSession(session, orderedRows())) ?? { ...session, activities: [] };
}

function deduplicatePrompts(session: CodexSession): CodexSession {
  const tools: ToolActivity[] = [];
  const prompts = new Map<string, Record<PromptActivity['origin'], PromptActivity[]>>();
  for (const [index, activity] of session.activities.entries()) {
    if (activity.type === 'tool') {
      tools.push(activity);
      continue;
    }
    // The response representation wraps each image with generated text. An
    // immediately following native image prompt from the same turn has the
    // canonical human text and excludes image paths and generated markup.
    const next = session.activities[index + 1];
    if (activity.origin === 'response' && activity.hasImage && activity.turnId &&
        next?.type === 'prompt' && next.origin === 'native' && next.hasImage &&
        next.turnId === activity.turnId && next.order === activity.order + 1) continue;
    const key = JSON.stringify([activity.turnId ?? activity.timestamp, activity.hash, activity.length]);
    let group = prompts.get(key);
    if (!group) {
      group = { native: [], legacy: [], response: [] };
      prompts.set(key, group);
    }
    group[activity.origin].push(activity);
  }
  const preferred: PromptActivity[] = [];
  for (const { native, legacy, response } of prompts.values()) {
    // Pair one observation of each kind per logical submission, preserving repeats.
    const count = Math.max(native.length, legacy.length, response.length);
    for (let i = 0; i < count; i++) preferred.push(native[i] ?? legacy[i] ?? response[i]);
  }
  return { ...session, activities: [...tools, ...preferred].sort((a, b) => a.order - b.order) };
}

function withReadableFile<T>(input: CodexInputReport, read: () => T): T | undefined {
  try {
    return read();
  } catch (error) {
    const operation = (error as NodeJS.ErrnoException).syscall;
    if (operation !== 'open' && operation !== 'read') throw error;
    input.unreadable_files++;
    return undefined;
  }
}

export function readCodexCorpus(inputPath: string): {
  sessions: CodexSession[];
  untimedStreams: number;
  input: CodexInputReport;
} {
  const filesBySession = new Map<string, RolloutFile[]>();
  const input: CodexInputReport = {
    files_seen: 0, unreadable_files: 0, unrecognized_files: 0, malformed_lines: 0, unterminated_malformed_lines: 0,
  };
  let untimedStreams = 0;
  const start = fs.statSync(inputPath);
  const stack = [inputPath];
  while (stack.length > 0) {
    const entry = stack.pop()!;
    const stat = fs.statSync(entry);
    if (stat.isDirectory()) {
      const children = fs.readdirSync(entry, { withFileTypes: true })
        .filter(child => child.isDirectory() || (child.isFile() && child.name.endsWith('.jsonl')))
        .map(child => path.join(entry, child.name))
        .sort();
      stack.push(...children.reverse());
      continue;
    }
    if (!start.isDirectory() || entry.endsWith('.jsonl')) {
      input.files_seen++;
      const unreadableBefore = input.unreadable_files;
      const file = withReadableFile(input, () => inspectRollout(entry, stat.size, input));
      if (file === 'untimed_exec') untimedStreams++;
      else if (file) {
        const files = filesBySession.get(file.session.id);
        if (files) files.push(file);
        else filesBySession.set(file.session.id, [file]);
      } else if (input.unreadable_files === unreadableBefore) input.unrecognized_files++;
    }
  }
  const sessions = [...filesBySession.values()].map(files => deduplicatePrompts(readSessionFiles(files, input)));
  return { sessions, untimedStreams, input };
}
