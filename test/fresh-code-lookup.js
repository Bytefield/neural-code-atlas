const { execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { refreshCodeIndex, lookupCode } = require('../dist/code-index.js');
const { lookupFreshCode } = require('../dist/fresh-code-lookup.js');
const { Storage } = require('../dist/storage.js');

function withWorktree(check) {
  const directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'atlas-fresh-lookup-')));
  const root = path.join(directory, 'repo');
  fs.mkdirSync(root);
  execFileSync('git', ['init', '-q'], { cwd: root });
  const storage = new Storage(path.join(root, '.nca', 'codex.db'));
  function write(file, content) {
    const target = path.join(root, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content);
    return target;
  }
  try {
    check({ storage, root, directory, write, lookup: query => lookupFreshCode(storage, root, query) });
  } finally {
    storage.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

module.exports = (test, assert) => {
  test('fresh lookup returns literal source, indexed symbols, paths and scoped misses', () => {
    withWorktree(({ storage, root, write, lookup }) => {
      const literal = 'feature.flag[7]*+?';
      const file = write('src/values.ts', `// current marker\nexport const VALUE = '${literal}';\n`);
      write('src/main.ts', '\nexport function readValue() { return "current value"; }\n');
      write('a/earlier.ts', 'export function readvalue() { return "case-variant"; }\n');
      const timestamp = new Date('2026-01-01T00:00:00Z');
      fs.utimesSync(file, timestamp, timestamp);
      refreshCodeIndex(storage, root);

      assert(lookupCode(storage, literal).nodes.length === 0, 'Fixture must reproduce the index-only miss');
      const text = lookup(literal);
      const found = text.nodes[0];
      assert(text.searchKind === 'text' && text.nodes.length === 1, 'Expected one literal source match');
      assert(found.matchKind === 'text' && found.file === 'src/values.ts' && found.line === 2 && found.column === 23, 'Incorrect source position');
      assert(found.excerpt.startLine === 1 && found.excerpt.text.includes(literal), 'Excerpt must include the literal');
      assert(lookup(literal.toUpperCase()).nodes[0].column === found.column, 'Case-insensitive literal matching must keep the original column');

      const symbol = lookup('readValue');
      assert(symbol.searchKind === 'symbol' && symbol.nodes[0].file === 'src/main.ts', 'Exact symbol should precede the case variant');
      assert(symbol.nodes[0].line === 2 && symbol.nodes[0].excerpt.text.includes('current value'), 'Symbol excerpt must use current source');
      const pathHit = lookup('src\\values.ts');
      assert(pathHit.searchKind === 'path' && pathHit.nodes[0].file === 'src/values.ts', 'Path lookup must include source without symbols');
      assert(pathHit.nodes[0].excerpt.text.includes(literal), 'Path excerpt must contain source');

      const miss = lookup('absent-origin-123');
      assert(miss.searchKind === 'none' && miss.coverage.status === 'complete', 'Expected a miss over the eligible files');
      assert(miss.coverage.scope === 'scanned-source-files' && miss.coverage.sourceFilesSearched === 3, 'Expected the scanned source scope and files searched');

      fs.writeFileSync(file, '\nexport const VALUE = "replacement-marker-9";\n');
      fs.utimesSync(file, timestamp, timestamp);
      refreshCodeIndex(storage, root);
      assert(lookup(literal).nodes.length === 0 && lookup('replacement-marker-9').nodes[0].line === 2, 'Source edits must be visible after unchanged-mtime refresh');

      fs.unlinkSync(file);
      const duringDelete = lookup('replacement-marker-9');
      assert(duringDelete.nodes.length === 0 && duringDelete.coverage.unavailableFiles === 1 && duringDelete.coverage.status === 'partial', 'A vanished manifest file must limit coverage');
      refreshCodeIndex(storage, root);
      assert(lookup('src/values.ts').coverage.eligibleFiles === 2, 'Refresh should remove the deleted file');
    });
  });

  test('fresh lookup does not use a stale indexed position after a racing edit', () => {
    withWorktree(({ storage, root, write, lookup }) => {
      const file = write('race.ts', 'export function beforeRace() { return 1; }\n');
      refreshCodeIndex(storage, root);
      fs.writeFileSync(file, '\n\nexport function beforeRace() { return 2; }\n');
      const found = lookup('beforeRace');
      assert(found.searchKind === 'text' && found.nodes[0].line === 3 && found.coverage.changedFiles === 1, 'A stale symbol must fall back to current source');
    });
  });

  test('fresh lookup limits excerpts and serialized payload while keeping the matching line', () => {
    withWorktree(({ storage, root, write, lookup }) => {
      const marker = 'bounded-marker-7';
      const longLine = `// ${'\\'.repeat(250)}${marker}${'🚀"'.repeat(250)}\n`;
      for (let index = 0; index < 8; index++) write(`long-${index}.ts`, longLine.repeat(24));
      refreshCodeIndex(storage, root);
      const found = lookup(marker);
      assert(found.searchKind === 'text' && found.truncated && found.nodes.length > 0 && found.nodes.length <= 5, 'Expected a truncated match list');
      const frame = JSON.stringify({ jsonrpc: '2.0', id: 3, result: { content: [{ type: 'text', text: JSON.stringify(found) }] } });
      assert(Buffer.byteLength(`${frame}\n`) <= 12000, 'Serialized MCP frame exceeded the byte limit');
      assert(found.coverage.sourceFilesSearched < found.coverage.eligibleFiles && found.coverage.status === 'partial', 'Early truncation must report incomplete traversal');
      const first = found.nodes[0];
      assert(first.file === 'long-0.ts' && first.line === 1, 'Expected deterministic file and line order');
      assert(new Set(found.nodes.map(node => node.file)).size === found.nodes.length, 'Text hits should cover distinct files');
      assert(first.excerpt.endLine - first.excerpt.startLine + 1 <= 12, 'Excerpt has too many lines');
      assert(first.excerpt.truncated && first.excerpt.text.includes(marker), 'Long-line clipping must preserve the matching text');
    });
  });

  test('fresh lookup excludes ignored, sensitive, generated and out-of-root source', () => {
    withWorktree(({ storage, root, directory, write, lookup }) => {
      write('.nca/config.json', JSON.stringify({ include_extensions: ['ts', 'env'] }));
      write('.gitignore', 'ignored.ts\n');
      write('.env', 'TOKEN=UnpublishedMarker');
      write('.env.ts', 'export const key = "UnpublishedMarker";');
      write('ignored.ts', 'export function unpublishedFn() { return "UnpublishedMarker"; }');
      write('node_modules/module/index.ts', 'export const key = "UnpublishedMarker";');
      write('client.generated.ts', 'export const key = "UnpublishedMarker";');
      write('config.secrets.ts', 'export function unpublishedSecretFn() { return "UnpublishedMarker"; }');
      write('generated-banner.ts', '/**\n * @generated by a compiler, do not edit.\n */\nexport function unpublishedGeneratedFn() { return "UnpublishedMarker"; }');
      const link = write('later-link.ts', '// turns into symlink after scanning');
      const outside = path.join(directory, 'outside.ts');
      fs.writeFileSync(outside, 'export const key = "UnpublishedMarker";');
      refreshCodeIndex(storage, root);

      assert(lookup('unpublishedFn').nodes.length === 0, 'Ignored source exposed a symbol');
      assert(lookup('unpublishedSecretFn').nodes.length === 0, 'Sensitive source exposed a symbol');
      assert(lookup('unpublishedGeneratedFn').nodes.length === 0, 'Generated header did not exclude a symbol');
      assert(lookup('generated-banner.ts').nodes.length === 0, 'Generated header did not exclude a path result');
      assert(lookup('UnpublishedMarker').nodes.length === 0, 'Excluded source exposed text');
      fs.unlinkSync(link);
      fs.symlinkSync(outside, link, 'file');
      storage.upsertFileRecord(outside, 0, 'outside');
      const tracked = storage.getTrackedFilesUnder.bind(storage);
      storage.getTrackedFilesUnder = root => [...tracked(root), outside];
      const guarded = lookup('UnpublishedMarker');
      assert(guarded.nodes.length === 0 && guarded.coverage.status === 'partial' && guarded.coverage.unavailableFiles === 1, 'Symlinked source was not safely excluded');
    });
  });
};
