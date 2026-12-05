const { execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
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
  test('fresh lookup returns literal source, preferred definitions, paths and scoped misses', () => {
    withWorktree(({ write, lookup }) => {
      const literal = 'feature.flag[7]*+?';
      write('main.ts', "import './src/values.ts';\n");
      write('src/values.ts', "// current marker\nexport const VALUE = '" + literal + "';\n");
      write('a/earlier.ts', 'readValue();\n');
      write('b/case-variant.ts', 'export function readvalue() { return "case-variant"; }\n');
      write('src/main.ts', '\nexport function readValue() { return "current value"; }\n');

      const source = lookup(literal);
      const found = source.nodes[0];
      assert(source.searchKind === 'source' && source.nodes.length === 1, 'Expected one literal source match');
      assert(found.matchKind === 'text' && found.file === 'src/values.ts' && found.line === 2 && found.column === 23, 'Incorrect source position');
      assert(found.excerpt.startLine === 1 && found.excerpt.text.includes(literal), 'Excerpt must include the literal');
      assert(lookup(literal.toUpperCase()).nodes[0].column === found.column, 'Case-insensitive literal matching must keep the original column');

      const symbol = lookup('readValue');
      assert(symbol.searchKind === 'source' && symbol.nodes[0].file === 'src/main.ts', 'Exact definition should precede the mention and the case variant');
      assert(symbol.nodes[0].matchKind === 'symbol' && symbol.nodes[0].line === 2 && symbol.nodes[0].excerpt.text.includes('current value'), 'Expected a current parsed declaration');
      const pathHit = lookup('src\\values.ts');
      assert(pathHit.searchKind === 'path' && pathHit.nodes[0].file === 'src/values.ts', 'Path lookup must include source without symbols');
      assert(pathHit.nodes[0].excerpt.text.includes(literal), 'Path excerpt must contain source');
      const forwardPath = lookup('src/values.ts');
      assert(forwardPath.searchKind === 'path' && forwardPath.nodes[0].file === 'src/values.ts', 'An exact path must take precedence over a mention in another file');

      const miss = lookup('absent-origin-123');
      assert(miss.searchKind === 'none' && miss.coverage.status === 'complete', 'Expected a miss over the eligible files');
      assert(miss.coverage.scope === 'live-rg' && miss.coverage.references === 'not-enumerated', 'Scope must describe the live source search, not indexed references');
    });
  });

  test('fresh lookup limits excerpts and serialized payload while keeping the matching line', () => {
    withWorktree(({ write, lookup }) => {
      const marker = 'bounded-marker-7';
      const longLine = '// ' + '\\'.repeat(250) + marker + '🚀"'.repeat(250) + '\n';
      for (let index = 0; index < 8; index++) write('long-' + index + '.ts', longLine.repeat(24));
      const found = lookup(marker);
      assert(found.searchKind === 'source' && found.truncated && found.nodes.length > 0 && found.nodes.length <= 5, 'Expected a truncated match list');
      const frame = JSON.stringify({ jsonrpc: '2.0', id: 3, result: { content: [{ type: 'text', text: JSON.stringify(found) }] } });
      assert(Buffer.byteLength(frame + '\n') <= 12000, 'Serialized MCP frame exceeded the byte limit');
      assert(found.coverage.status === 'partial' && found.contentVerified <= 5, 'Bounded source search must report partial coverage');
      const first = found.nodes[0];
      assert(found.filesRefreshed === found.nodes.length, 'Files rejected by the wire budget must not be persisted');
      assert(first.file === 'long-0.ts' && first.line === 1, 'Expected deterministic file and line order');
      assert(new Set(found.nodes.map(node => node.file)).size === found.nodes.length, 'Text hits should cover distinct files');
      assert(first.excerpt.endLine - first.excerpt.startLine + 1 <= 12, 'Excerpt has too many lines');
      assert(first.excerpt.truncated && first.excerpt.text.includes(marker), 'Long-line clipping must preserve the matching text');
    });
  });

  test('fresh lookup enforces configured, ignored, sensitive, generated and link exclusions', () => {
    withWorktree(({ root, directory, write, lookup }) => {
      write('.nca/config.json', JSON.stringify({ include_extensions: ['ts', 'env'], exclude: ['excluded'], max_file_size_kb: 1 }));
      write('.gitignore', 'ignored.ts\n');
      write('.rgignore', '!ignored.ts\nrgignored.ts\n');
      const marker = 'UnpublishedMarker';
      const source = 'export function unpublishedFn() { return "' + marker + '"; }';
      write('.env', 'TOKEN=' + marker);
      write('.env.ts', source);
      write('ignored.ts', source);
      write('rgignored.ts', source);
      write('node_modules/module/index.ts', source);
      write('client.generated.ts', source);
      write('config.secrets.ts', source);
      write('excluded/custom.ts', source);
      write('excluded-extension.py', source);
      write('oversized.ts', source + ' '.repeat(1024));
      write('generated-banner.ts', '/**\n * @generated by a compiler, do not edit.\n */\n' + source);
      const outside = path.join(directory, 'outside.ts');
      fs.writeFileSync(outside, source);
      fs.symlinkSync(outside, path.join(root, 'outside-link.ts'), 'file');

      assert(lookup('unpublishedFn').nodes.length === 0, 'Excluded source exposed a symbol');
      assert(lookup(marker).nodes.length === 0, 'Excluded source exposed text');
      for (const file of ['ignored.ts', 'rgignored.ts', 'generated-banner.ts', 'outside-link.ts', 'config.secrets.ts', 'custom.ts', 'oversized.ts']) {
        assert(lookup(file).nodes.length === 0, file + ' was exposed by path fallback');
      }
    });
  });
  test('fresh lookup honors literal directory exclusions and bounded configuration', () => {
    withWorktree(({ write, lookup }) => {
      const marker = 'configured-marker';
      const source = 'export const marker = "' + marker + '";\n';
      write('team@internal/private.ts', source);
      write('team[literal]/private.ts', source);
      write('src/public.ts', source);
      write('.nca/config.json', JSON.stringify({
        exclude: ['team@internal', 'team[literal]'],
        unrelated: 'x'.repeat(40 * 1024),
      }));
      const allowed = lookup(marker);
      assert(allowed.nodes.length === 1 && allowed.nodes[0].file === 'src/public.ts', 'Large readable configuration and literal directory names must be honored');
      write('.nca/config.json', JSON.stringify({ max_file_size_kb: 0 }));
      assert(lookup(marker).nodes.length === 0 && lookup('src/public.ts').nodes.length === 0, 'Zero size limit must exclude nonempty files');
      write('.nca/config.json', 'x'.repeat(1024 * 1024 + 1));
      const blocked = lookup(marker);
      assert(blocked.nodes.length === 0 && blocked.configError === 'unavailable' && blocked.coverage.status === 'partial', 'Unreadable configuration must fail closed');
    });
  });
};
module.exports.withWorktree = withWorktree;
