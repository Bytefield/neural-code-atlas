import { spawnSync } from 'child_process';
import { createHash } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { lookupCode } from './code-index.js';
import type { Storage } from './storage.js';

const MAX_MATCHES = 5;
const MAX_RESPONSE_BYTES = 12_000;
const RESPONSE_ENVELOPE_RESERVE_BYTES = 256;
const MAX_SOURCE_BYTES = 1024 * 1024;
const EXCERPT_LINES = 12;
const EXCERPT_LINE_CHARS = 160;
const SOURCE_EXTENSIONS = /\.(?:[cm]?[jt]sx?|py)$/i;
const EXCLUDED_DIRECTORIES = /^(?:node_modules|dist|build|coverage|vendor|generated|__generated__|env|venv|secrets?|credentials?|__pycache__)$/i;
const EXCLUDED_FILES = /^\.|(?:^|[._-])(?:secrets?|credentials?|private[-_]?keys?|api[-_]?keys?)(?:[._-]|$)|(?:^|\.)(?:gen|generated|min|bundle)\.[^.]+$/i;

type MatchKind = 'symbol' | 'path' | 'text';

interface SourceExcerpt {
  startLine: number;
  endLine: number;
  text: string;
  truncated: boolean;
}

interface FreshCodeMatch {
  name: string;
  file: string;
  line: number;
  column?: number;
  matchKind: MatchKind;
  excerpt: SourceExcerpt;
}

export interface FreshCodeLookupResult {
  nodes: FreshCodeMatch[];
  searchKind: MatchKind | 'none';
  truncated: boolean;
  skippedFiles: number;
  coverage: {
    scope: 'scanned-source-files';
    eligibleFiles: number;
    excludedFiles: number;
    sourceFilesSearched: number;
    unavailableFiles: number;
    changedFiles: number;
    gitIgnoreStatus: 'checked' | 'unavailable';
    status: 'complete' | 'partial';
  };
}

function relativeSourcePath(root: string, file: string): string | null {
  if (!path.isAbsolute(file)) return null;
  const relative = path.relative(root, file);
  if (!relative || path.isAbsolute(relative) || relative === '..' || relative.startsWith(`..${path.sep}`)) return null;
  return relative.split(path.sep).join('/');
}

function allowedSource(relative: string): boolean {
  const parts = relative.split('/');
  const basename = parts.pop()!;
  return SOURCE_EXTENSIONS.test(basename) && !EXCLUDED_FILES.test(basename)
    && parts.every(part => !part.startsWith('.') && !EXCLUDED_DIRECTORIES.test(part));
}

function ignoredFiles(root: string, files: string[]): Set<string> | null {
  if (!files.length) return new Set();
  // Prefix colon-leading names to prevent Git from interpreting pathspec magic.
  const input = `${files.map(file => file.startsWith(':') ? `./${file}` : file).join('\0')}\0`;
  const result = spawnSync('git', ['check-ignore', '-z', '--stdin'], {
    cwd: root,
    input,
    encoding: 'utf8',
    maxBuffer: Math.max(1024 * 1024, Buffer.byteLength(input)),
    timeout: 5000,
    windowsHide: true,
  });
  if (result.error || (result.status !== 0 && result.status !== 1)) return null;
  return new Set(result.stdout.split('\0').filter(Boolean).map(file => file.replace(/^\.\//, '')));
}

function readSource(file: string): string | null {
  let descriptor: number | undefined;
  try {
    // The caller supplies normalized paths beneath the canonical root. Reject links
    // in the file or an intervening directory before using the opened descriptor.
    if (fs.realpathSync(file) !== file) return null;
    descriptor = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
    const stat = fs.fstatSync(descriptor);
    if (!stat.isFile() || stat.size > MAX_SOURCE_BYTES) return null;
    const entry = fs.lstatSync(file);
    if (!entry.isFile() || entry.dev !== stat.dev || entry.ino !== stat.ino || fs.realpathSync(file) !== file) return null;

    const buffer = Buffer.alloc(stat.size + 1);
    let length = 0;
    while (length < buffer.length) {
      const read = fs.readSync(descriptor, buffer, length, buffer.length - length, length);
      if (!read) break;
      length += read;
    }
    const end = fs.fstatSync(descriptor);
    if (length !== stat.size || end.mtimeMs !== stat.mtimeMs || end.ctimeMs !== stat.ctimeMs) return null;
    const bytes = buffer.subarray(0, length);
    const content = bytes.toString('utf8');
    if (content.includes('\0') || !bytes.equals(Buffer.from(content, 'utf8'))) return null;
    return content;
  } catch {
    return null;
  } finally {
    if (descriptor !== undefined) fs.closeSync(descriptor);
  }
}

function generatedSource(content: string): boolean {
  const banner = content.slice(0, 1024).match(/^(?:\s*(?:\/\*[\s\S]*?(?:\*\/|$)|\/\/[^\n]*|#[^\n]*))+/)?.[0] ?? '';
  return /@generated\b|\b(?:do not edit|automatically generated)\b/i.test(banner);
}

function sourceLines(content: string): string[] {
  const lines = content.split(/\r?\n/);
  if (lines.length > 1 && lines[lines.length - 1] === '') lines.pop();
  return lines;
}

function excerptAt(lines: string[], line: number, anchor = 0): SourceExcerpt {
  const start = Math.max(0, line - 5);
  const end = Math.min(lines.length, start + EXCERPT_LINES);
  let truncated = false;
  const text = lines.slice(start, end).map((sourceLine, offset) => {
    if (sourceLine.length <= EXCERPT_LINE_CHARS) return sourceLine;
    truncated = true;
    const focus = start + offset + 1 === line ? anchor : 0;
    const from = Math.max(0, focus - 20);
    const to = from + EXCERPT_LINE_CHARS - 2;
    return `${from ? '…' : ''}${sourceLine.slice(from, to)}${to < sourceLine.length ? '…' : ''}`;
  }).join('\n');
  return { startLine: start + 1, endLine: end, text, truncated };
}

function symbolRank(name: string, query: string): number {
  if (name === query) return 0;
  const lower = name.toLowerCase();
  const term = query.toLowerCase();
  if (lower === term) return 1;
  return lower.includes(term) ? 2 : 3;
}

function compareStrings(left: string, right: string): number {
  return left < right ? -1 : Number(left > right);
}

/** Use after refreshing the index with this worktree's canonical absolute root. */
export function lookupFreshCode(storage: Storage, root: string, query: string): FreshCodeLookupResult {
  if (!path.isAbsolute(root) || !query) throw new Error('Provide an absolute worktree root and a code query.');
  const tracked = storage.getTrackedFilesUnder(root);
  const candidates = new Map<string, string>();
  for (const file of tracked) {
    const relative = relativeSourcePath(root, file);
    if (relative && allowedSource(relative)) candidates.set(relative, path.resolve(file));
  }
  const ignored = ignoredFiles(root, [...candidates.keys()]);
  const files = ignored ? [...candidates.keys()].filter(file => !ignored.has(file)).sort(compareStrings) : [];
  const allowed = new Set(files);
  const result: FreshCodeLookupResult = {
    nodes: [],
    searchKind: 'none',
    truncated: false,
    skippedFiles: storage.getUnindexedFiles().length,
    coverage: {
      scope: 'scanned-source-files',
      eligibleFiles: files.length,
      excludedFiles: tracked.length - candidates.size + (ignored?.size ?? 0),
      sourceFilesSearched: 0,
      unavailableFiles: 0,
      changedFiles: 0,
      gitIgnoreStatus: ignored ? 'checked' : 'unavailable',
      status: ignored ? 'complete' : 'partial',
    },
  };
  if (result.skippedFiles) result.coverage.status = 'partial';
  if (!files.length) return result;

  const blocked = new Set<string>();
  const changed = new Set<string>();
  function source(relative: string): string | null {
    if (blocked.has(relative)) return null;
    const content = readSource(candidates.get(relative)!);
    if (content === null) {
      blocked.add(relative);
      result.coverage.unavailableFiles++;
      result.coverage.status = 'partial';
    } else if (generatedSource(content)) {
      blocked.add(relative);
      result.coverage.eligibleFiles--;
      result.coverage.excludedFiles++;
      return null;
    }
    return content;
  }
  function freshLines(relative: string): { lines: string[]; currentIndex: boolean } | null {
    const content = source(relative);
    if (content === null) return null;
    const record = storage.getFileRecord(candidates.get(relative)!);
    const currentIndex = record?.sha256 === createHash('sha256').update(content).digest('hex');
    if (!currentIndex) {
      changed.add(relative);
      result.coverage.changedFiles = changed.size;
      result.coverage.status = 'partial';
    }
    return { lines: sourceLines(content), currentIndex };
  }
  function add(match: FreshCodeMatch): boolean {
    result.searchKind = match.matchKind;
    if (result.nodes.length < MAX_MATCHES) {
      result.nodes.push(match);
      if (responseFits({ ...result, truncated: false })) {
        result.truncated ||= match.excerpt.truncated;
        return true;
      }
      result.nodes.pop();
    }
    result.truncated = true;
    return false;
  }
  function responseFits(value: FreshCodeLookupResult): boolean {
    // Count the escaped UTF-8 bytes that MCP writes and reserve ordinary framing.
    const textBytes = Buffer.byteLength(JSON.stringify(JSON.stringify(value))) - 2;
    return textBytes + RESPONSE_ENVELOPE_RESERVE_BYTES <= MAX_RESPONSE_BYTES;
  }
  function finalize(): FreshCodeLookupResult {
    // Coverage counters can grow after accepting the final match.
    while (result.nodes.length && !responseFits(result)) {
      result.nodes.pop();
      result.truncated = true;
    }
    return result;
  }

  const indexed = lookupCode(storage, query, false).nodes;
  if (indexed.length === 50) result.truncated = true;
  const exact = storage.getNodeByName(query);
  if (exact && !indexed.some(node => node.file === exact.file && node.line === exact.line + 1 && node.name === exact.name)) {
    indexed.push({ name: exact.name, file: exact.file, line: exact.line + 1, type: exact.type });
  }
  const symbols = indexed.flatMap(({ name, file, line }) => {
    const relative = relativeSourcePath(root, file);
    const rank = symbolRank(name, query);
    return relative && allowed.has(relative) && rank < 3 ? [{ name, file: relative, line, rank }] : [];
  }).sort((a, b) => a.rank - b.rank || compareStrings(a.file, b.file) || a.line - b.line || compareStrings(a.name, b.name));

  const indexedSources = new Map<string, ReturnType<typeof freshLines>>();
  for (const { name, file, line } of symbols) {
    if (!indexedSources.has(file)) indexedSources.set(file, freshLines(file));
    const indexedSource = indexedSources.get(file);
    if (!indexedSource?.currentIndex || line < 1 || line > indexedSource.lines.length) continue;
    const anchor = Math.max(0, indexedSource.lines[line - 1].indexOf(name));
    if (!add({ name, file, line, matchKind: 'symbol', excerpt: excerptAt(indexedSource.lines, line, anchor) })) return finalize();
  }
  if (result.nodes.length) return finalize();

  const pathQuery = query.replace(/\\/g, '/').toLowerCase();
  const paths = files.filter(file => file.toLowerCase().includes(pathQuery));
  paths.sort((a, b) => Number(b.toLowerCase() === pathQuery) - Number(a.toLowerCase() === pathQuery) || compareStrings(a, b));
  for (const file of paths) {
    const indexedSource = freshLines(file);
    if (!indexedSource) continue;
    const { lines, currentIndex } = indexedSource;
    const nodes = currentIndex ? storage.getNodesByFile(candidates.get(file)!) : [];
    const locations = nodes.length ? nodes.map(({ name, line }) => ({ name, line: line + 1 })) : [{ name: path.posix.basename(file), line: 1 }];
    for (const { name, line } of locations) {
      if (line < 1 || line > lines.length) continue;
      const anchor = Math.max(0, lines[line - 1].indexOf(name));
      if (!add({ name, file, line, matchKind: 'path', excerpt: excerptAt(lines, line, anchor) })) return finalize();
    }
  }
  if (result.nodes.length) return finalize();

  const literalQuery = new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'iu');
  for (const file of files) {
    const content = source(file);
    if (content === null) continue;
    result.coverage.sourceFilesSearched++;
    const lines = sourceLines(content);
    const index = lines.findIndex(line => literalQuery.test(line));
    if (index < 0) continue;
    const line = index + 1;
    const anchor = lines[index].search(literalQuery);
    if (!add({ name: query, file, line, column: anchor + 1, matchKind: 'text', excerpt: excerptAt(lines, line, anchor) })) {
      if (result.coverage.sourceFilesSearched < result.coverage.eligibleFiles) result.coverage.status = 'partial';
      return finalize();
    }
    result.truncated ||= literalQuery.test(lines[index].slice(anchor + 1))
      || lines.some((source, offset) => offset > index && literalQuery.test(source));
  }
  return finalize();
}
