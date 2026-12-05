import { spawnSync } from 'child_process';
import { createHash } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { NCAParser, PARSER_VERSION } from './parser.js';
import type { NCNode, Storage } from './storage.js';

const MAX_MATCHES = 5;
const MAX_RESPONSE_BYTES = 12_000;
const RESPONSE_ENVELOPE_RESERVE_BYTES = 256;
const MAX_SOURCE_BYTES = 1024 * 1024;
const MAX_RG_OUTPUT_BYTES = 2 * 1024 * 1024;
const MAX_RG_TIME_MS = 10_000;
const MAX_GIT_IGNORE_TIME_MS = 2500;
const MAX_LINES_PER_FILE = 12;
const EXCERPT_LINES = 12;
const EXCERPT_LINE_CHARS = 160;
const SOURCE_EXTENSIONS = ['ts', 'tsx', 'js', 'jsx', 'mjs', 'cjs', 'py'];
const EXCLUDED_DIRECTORIES = [
  'node_modules', 'dist', 'build', 'coverage', 'vendor', 'generated', '__generated__',
  'env', 'venv', 'secrets', 'secret', 'credentials', 'credential', '__pycache__',
];
const SENSITIVE_NAMES = '{secret,secrets,credential,credentials,privatekey,privatekeys,private-key,private-keys,private_key,private_keys,apikey,apikeys,api-key,api-keys,api_key,api_keys}';
const GENERATED_NAMES = '{gen,generated,min,bundle}';
const EXCLUDED_FILES = /^\.|(?:^|[._-])(?:secrets?|credentials?|private[-_]?keys?|api[-_]?keys?)(?:[._-]|$)|(?:^|\.)(?:gen|generated|min|bundle)\.[^.]+$/i;

type MatchKind = 'symbol' | 'path' | 'text';
type RgError = 'missing' | 'timeout' | 'output-limit' | 'failed';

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
  searchKind: 'source' | 'path' | 'none';
  truncated: boolean;
  skippedFiles: number;
  filesRefreshed: number;
  parsed: number;
  contentVerified: number;
  rgError?: RgError;
  gitIgnoreError?: 'failed';
  configError?: 'unavailable';
  coverage: {
    scope: 'live-rg';
    status: 'complete' | 'partial';
    references: 'not-enumerated';
  };
}

interface SourcePolicy {
  extensions: string[];
  excludedDirectories: Set<string>;
  maxBytes: number;
}

interface SourceSnapshot {
  text: string;
  mtime: number;
}

interface SourceHit {
  line: number;
  column: number;
  text: string;
  rank: number;
}

interface Candidate {
  relative: string;
  hit?: SourceHit;
}

interface RgMatchEvent {
  type: 'match';
  data: {
    path: { text?: string };
    lines: { text?: string };
    line_number: number;
    submatches: { start: number; match: { text?: string } }[];
  };
}

function readSource(file: string, maxBytes: number): SourceSnapshot | null {
  let descriptor: number | undefined;
  try {
    // Reject links in the file or an intervening directory before reading the descriptor.
    if (fs.realpathSync(file) !== file) return null;
    descriptor = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
    const stat = fs.fstatSync(descriptor);
    if (!stat.isFile() || stat.size > maxBytes) return null;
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
    const text = bytes.toString('utf8');
    if (text.includes('\0') || !bytes.equals(Buffer.from(text, 'utf8'))) return null;
    return { text, mtime: Math.floor(stat.mtimeMs) };
  } catch {
    return null;
  } finally {
    if (descriptor !== undefined) fs.closeSync(descriptor);
  }
}

function loadSourcePolicy(root: string): SourcePolicy | null {
  let config: { exclude?: unknown; include_extensions?: unknown; max_file_size_kb?: unknown } = {};
  const configFile = path.join(root, '.nca', 'config.json');
  try {
    fs.lstatSync(configFile);
    const raw = readSource(configFile, MAX_SOURCE_BYTES);
    if (!raw) return null;
    config = JSON.parse(raw.text);
    if (!config || typeof config !== 'object' || Array.isArray(config)) return null;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return null;
  }
  const configuredExtensions = Array.isArray(config.include_extensions)
    ? config.include_extensions.filter((ext): ext is string => typeof ext === 'string').map(ext => ext.replace(/^\./, '').toLowerCase())
    : SOURCE_EXTENSIONS;
  const configuredDirectories = Array.isArray(config.exclude)
    ? config.exclude.filter((dir): dir is string => typeof dir === 'string' && dir.length > 0 && !/[\0/]/.test(dir))
    : [];
  const maxKB = config.max_file_size_kb;
  return {
    extensions: SOURCE_EXTENSIONS.filter(ext => configuredExtensions.includes(ext)),
    excludedDirectories: new Set([...EXCLUDED_DIRECTORIES, ...configuredDirectories.map(dir => dir.toLowerCase())]),
    maxBytes: typeof maxKB === 'number' && maxKB >= 0
      ? Math.min(MAX_SOURCE_BYTES, Math.floor(maxKB * 1024))
      : 512 * 1024,
  };
}

function allowedRelativePath(root: string, file: string, policy: SourcePolicy): string | null {
  if (path.isAbsolute(file)) return null;
  const relative = path.relative(root, path.resolve(root, file));
  if (!relative || path.isAbsolute(relative) || relative === '..' || relative.startsWith('..' + path.sep)) return null;
  const parts = relative.split(path.sep);
  const basename = parts.pop()!;
  const extension = path.extname(basename).slice(1).toLowerCase();
  if (!policy.extensions.includes(extension) || EXCLUDED_FILES.test(basename)
    || parts.some(part => part.startsWith('.') || policy.excludedDirectories.has(part.toLowerCase()))) return null;
  return relative.split(path.sep).join('/');
}

function runRg(root: string, policy: SourcePolicy, args: string[]): { stdout: string; error?: RgError } {
  const extensionGlobs = policy.extensions.map(ext => '*.' + Array.from(ext, letter => '[' + letter + letter.toUpperCase() + ']').join(''));
  // Keep the command line bounded for large config files. Every directory is
  // checked again against the raw policy before a candidate can be read.
  const excludedGlobs: string[] = [];
  let remainingGlobBytes = 4096;
  for (const dir of policy.excludedDirectories) {
    if (dir.startsWith('.')) continue;
    const glob = dir.replace(/[\\?*[\]{}]/g, '\\$&');
    remainingGlobBytes -= Buffer.byteLength(glob) + 10;
    if (remainingGlobBytes < 0) break;
    excludedGlobs.push(glob);
  }
  const exclusions = [
    '.*', ...excludedGlobs,
    SENSITIVE_NAMES + '[._-]*', '*[._-]' + SENSITIVE_NAMES + '[._-]*',
    '*[._-]' + SENSITIVE_NAMES, GENERATED_NAMES + '.*', '*.' + GENERATED_NAMES + '.*',
  ];
  // An inclusive --glob can override Git ignore rules. A type filter keeps those rules in force.
  // Sort candidates in JavaScript so rg can traverse the worktree in parallel.
  const process = spawnSync('rg', [
    '--no-config', '--no-follow', '--no-require-git', '--glob-case-insensitive',
    ...extensionGlobs.flatMap(glob => ['--type-add', 'nca:' + glob]), '--type=nca',
    ...exclusions.flatMap(glob => ['--glob', '!' + glob]),
    '--max-filesize=' + policy.maxBytes, ...args, '.',
  ], {
    cwd: root,
    encoding: 'utf8',
    maxBuffer: MAX_RG_OUTPUT_BYTES,
    timeout: MAX_RG_TIME_MS,
    windowsHide: true,
  });
  const errors: Record<string, RgError> = { ENOENT: 'missing', ETIMEDOUT: 'timeout', ENOBUFS: 'output-limit' };
  const error = process.error ? errors[(process.error as NodeJS.ErrnoException).code ?? ''] ?? 'failed'
    : process.status !== 0 && process.status !== 1 ? 'failed' : undefined;
  return { stdout: process.stdout ?? '', error };
}

function gitIgnoredPaths(root: string, candidates: Candidate[]): Set<string> | null {
  if (!candidates.length) return new Set();
  // Git treats a leading colon as pathspec syntax. Prefix such relative paths
  // with ./ and use NUL delimiters to preserve spaces and newlines in filenames.
  const input = candidates.map(({ relative }) => relative.startsWith(':') ? './' + relative : relative).join('\0') + '\0';
  const git = spawnSync('git', ['check-ignore', '--no-index', '-z', '--stdin'], {
    cwd: root,
    input,
    encoding: 'utf8',
    maxBuffer: MAX_RG_OUTPUT_BYTES,
    timeout: MAX_GIT_IGNORE_TIME_MS,
    windowsHide: true,
  });
  if (git.error || (git.status !== 0 && git.status !== 1)) return null;
  return new Set(git.stdout.split('\0').filter(Boolean).map(file => file.replace(/^\.\//, '')));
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
    return (from ? '…' : '') + sourceLine.slice(from, to) + (to < sourceLine.length ? '…' : '');
  }).join('\n');
  return { startLine: start + 1, endLine: end, text, truncated };
}

function compareStrings(left: string, right: string): number {
  return left < right ? -1 : Number(left > right);
}

function sourceCandidates(root: string, policy: SourcePolicy, query: string, result: FreshCodeLookupResult): Candidate[] {
  const rg = runRg(root, policy, ['--json', '--no-encoding', '--max-count=' + MAX_LINES_PER_FILE, '-F', '-i', '-e', query]);
  result.rgError = rg.error;
  const files = new Map<string, { hit: SourceHit; count: number }>();
  // Each JSON record is newline delimited. A stopped process can leave an incomplete final record.
  for (const record of rg.stdout.split('\n').slice(0, -1)) {
    const event = JSON.parse(record) as RgMatchEvent | { type: 'begin' | 'end' | 'summary' };
    if (event.type !== 'match') continue;
    const { path: file, lines, line_number: line, submatches } = event.data;
    const relative = file.text && allowedRelativePath(root, file.text, policy);
    if (!relative || lines.text === undefined) continue;
    const text = lines.text.replace(/\r?\n$/, '');
    const exact = submatches.find(match => match.match.text === query);
    const submatch = exact ?? submatches[0];
    const column = Buffer.from(text).subarray(0, submatch.start).toString('utf8').length + 1;
    // Rank declarations before usages using only rg lines. Tree-sitter verifies exact symbol metadata
    // later, after the file budget is applied.
    const likelyDefinition = /\b(?:function|class|const|let|var|def|interface|type|enum)\s+$/.test(text.slice(0, column - 1));
    const rank = (likelyDefinition ? 0 : 2) + Number(!exact);
    const previous = files.get(relative);
    const hit = !previous || rank < previous.hit.rank ? { line, column, text, rank } : previous.hit;
    const count = (previous?.count ?? 0) + 1;
    files.set(relative, { hit, count });
    if (count === MAX_LINES_PER_FILE) result.truncated = true;
  }
  return [...files].map(([relative, { hit }]) => ({ relative, hit }))
    .sort((a, b) => a.hit.rank - b.hit.rank || compareStrings(a.relative, b.relative));
}

function pathCandidates(root: string, policy: SourcePolicy, query: string, result: FreshCodeLookupResult): Candidate[] {
  const rg = runRg(root, policy, ['--files', '--null']);
  result.rgError = rg.error;
  const term = query.replace(/\\/g, '/').replace(/^\.\//, '').toLowerCase();
  return rg.stdout.split('\0').slice(0, -1)
    .flatMap(file => {
      const relative = allowedRelativePath(root, file, policy);
      return relative?.toLowerCase().includes(term) ? [{ relative }] : [];
    })
    .sort((a, b) => pathRank(a.relative, term) - pathRank(b.relative, term) || compareStrings(a.relative, b.relative));
}

function pathRank(relative: string, term: string): number {
  const lower = relative.toLowerCase();
  if (lower === term) return 0;
  return path.posix.basename(lower) === term ? 1 : 2;
}

function matchedFileNodes(
  storage: Storage, root: string, file: string, source: SourceSnapshot, result: FreshCodeLookupResult, parser: () => NCAParser,
): { nodes: NCNode[]; persist?: () => void } {
  const hash = createHash('sha256').update(source.text).digest('hex');
  result.contentVerified++;
  const stampKey = 'fresh_code_parser:' + file;
  const stamp = PARSER_VERSION + ':' + hash;
  const fallbackStamp = stamp + ':fallback';
  // Read the file record and its nodes from the same SQLite snapshot.
  const cachedNodes = storage.db.transaction(() => {
    const record = storage.getFileRecord(file);
    if (record?.sha256 !== hash) return null;
    const cached = storage.db.prepare('SELECT value FROM schema_meta WHERE key = ?').pluck().get(stampKey);
    const legacyCache = cached === undefined && storage.getParserVersion() === PARSER_VERSION;
    if (cached !== stamp && cached !== fallbackStamp && !legacyCache) return null;
    if (cached === fallbackStamp || (legacyCache && storage.getUnindexedFiles().some(entry => entry.path === file))) {
      result.coverage.status = 'partial';
    }
    return storage.getNodesByFile(file);
  })();
  if (cachedNodes) return { nodes: cachedNodes };

  result.parsed++;
  let nativeParseFailed = false;
  const nodes = parser().parseFile(file, hash, root, source.text, {
    onParseError: () => { nativeParseFailed = true; },
  });
  if (nativeParseFailed) result.coverage.status = 'partial';
  return {
    nodes,
    persist: () => {
      storage.db.transaction(() => {
        // Keep existing node IDs for the same declaration and remove moved or deleted declarations.
        storage.upsertNodes(nodes);
        storage.deleteRemovedCells(file, new Set(nodes.map(node => node.name + '@' + node.line)));
        storage.upsertFileRecord(file, source.mtime, hash);
        storage.db.prepare('INSERT OR REPLACE INTO schema_meta (key, value) VALUES (?, ?)').run(stampKey, nativeParseFailed ? fallbackStamp : stamp);
        if (nativeParseFailed) storage.recordUnindexed(file, 'parser_error');
        else storage.clearUnindexed(file);
      }).immediate();
      result.filesRefreshed++;
    },
  };
}

function responseFits(result: FreshCodeLookupResult): boolean {
  // Count escaped UTF-8 bytes that MCP writes and reserve ordinary framing.
  const textBytes = Buffer.byteLength(JSON.stringify(JSON.stringify(result))) - 2;
  return textBytes + RESPONSE_ENVELOPE_RESERVE_BYTES <= MAX_RESPONSE_BYTES;
}

/** Find current worktree source first, then refresh only the selected files for symbol context. */
export function lookupFreshCode(storage: Storage, root: string, query: string): FreshCodeLookupResult {
  if (!path.isAbsolute(root) || !query || /[\0\r\n]/.test(query) || Buffer.byteLength(query) > 1024) {
    throw new Error('Provide an absolute worktree root and a single-line code query of at most 1024 bytes.');
  }
  const result: FreshCodeLookupResult = {
    nodes: [],
    searchKind: 'none',
    truncated: false,
    skippedFiles: 0,
    filesRefreshed: 0,
    parsed: 0,
    contentVerified: 0,
    coverage: { scope: 'live-rg', status: 'complete', references: 'not-enumerated' },
  };
  const policy = loadSourcePolicy(root);
  if (!policy) {
    result.configError = 'unavailable';
    result.coverage.status = 'partial';
    return result;
  }
  if (!policy.extensions.length) return result;
  const { maxBytes } = policy;
  let parser: NCAParser | undefined;
  function collect(candidates: Candidate[], kind: 'source' | 'path', remaining: number): number {
    if (candidates.length > remaining) result.truncated = true;
    const selected = candidates.slice(0, remaining);
    // A higher-priority ripgrep ignore file can unignore a Git-ignored path.
    // Require both filters to allow each selected file before reading source.
    const ignored = gitIgnoredPaths(root, selected);
    if (!ignored) {
      result.gitIgnoreError = 'failed';
      result.coverage.status = 'partial';
      return 0;
    }
    for (const { relative, hit } of selected) {
      remaining--;
      if (ignored.has(relative)) continue;
      const file = path.join(root, relative);
      const source = readSource(file, maxBytes);
      if (!source) {
        result.skippedFiles++;
        result.coverage.status = 'partial';
        continue;
      }
      if (generatedSource(source.text)) continue;
      const lines = sourceLines(source.text);
      if (hit && lines[hit.line - 1] !== hit.text) {
        result.skippedFiles++;
        result.coverage.status = 'partial';
        continue;
      }
      let nodes: NCNode[] = [];
      let persist: (() => void) | undefined;
      try {
        ({ nodes, persist } = matchedFileNodes(storage, root, file, source, result, () => parser ??= new NCAParser()));
      } catch {
        // The current source stays available if its optional structural enrichment fails.
        result.coverage.status = 'partial';
      }
      const exactSymbol = hit && nodes.find(node => node.line + 1 === hit.line && node.name.toLowerCase() === query.toLowerCase());
      const definition = hit ? exactSymbol : nodes[0];
      const line = definition ? definition.line + 1 : hit?.line ?? 1;
      const excerpt = excerptAt(lines, hit?.line ?? line, hit ? hit.column - 1 : 0);
      result.nodes.push({
        name: definition?.name ?? (hit ? query : path.posix.basename(relative)),
        file: relative,
        line,
        ...(hit && { column: hit.column }),
        matchKind: hit ? exactSymbol ? 'symbol' : 'text' : 'path',
        excerpt,
      });
      result.searchKind = kind;
      result.truncated ||= excerpt.truncated;
      if (!responseFits(result)) {
        result.nodes.pop();
        result.truncated = true;
        break;
      }
      try {
        persist?.();
      } catch {
        result.coverage.status = 'partial';
      }
    }
    return remaining;
  }

  const looksLikePath = /[\\/]/.test(query) || policy.extensions.includes(path.extname(query).slice(1).toLowerCase());
  let remaining = MAX_MATCHES;
  const order = looksLikePath ? ['path', 'source'] as const : ['source', 'path'] as const;
  for (const kind of order) {
    const candidates = kind === 'source' ? sourceCandidates(root, policy, query, result) : pathCandidates(root, policy, query, result);
    remaining = collect(candidates, kind, remaining);
    if (result.nodes.length || result.rgError || !remaining) break;
  }
  if (result.rgError || result.truncated) result.coverage.status = 'partial';
  if (!result.nodes.length) result.searchKind = 'none';
  return result;
}
