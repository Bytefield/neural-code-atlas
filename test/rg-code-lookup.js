const childProcess = require('child_process');
const fs = require('fs');
const path = require('path');
const { withWorktree } = require('./fresh-code-lookup.js');
const { Scanner } = require('../dist/scanner.js');
const { Linker } = require('../dist/linker.js');
const { NCAParser, PARSER_VERSION } = require('../dist/parser.js');

module.exports = (test, assert) => {
  test('rg discovers live files without a global scan or linker and refreshes only candidates', () => {
    withWorktree(({ root, storage, write, lookup }) => {
      const scan = Scanner.prototype.scan;
      const link = Linker.prototype.link;
      const parse = NCAParser.prototype.parseFile;
      const calls = [];
      Scanner.prototype.scan = () => { calls.push('global scan'); throw new Error('Global scan called'); };
      Linker.prototype.link = () => { calls.push('global link'); throw new Error('Global linker called'); };
      NCAParser.prototype.parseFile = function (file, ...args) {
        calls.push(path.relative(root, file));
        return parse.call(this, file, ...args);
      };
      try {
        const file = write('value.ts', 'export function readConfig() {\n  return process.env.REDIS_URL;\n}\n');
        write('unrelated.ts', 'export function unrelated() { return false; }\n');
        const timestamp = new Date('2026-01-01T00:00:00Z');
        fs.utimesSync(file, timestamp, timestamp);
        const first = lookup('REDIS_URL');
        assert(first.searchKind === 'source' && first.nodes.length === 1, 'Expected one source hit');
        assert(first.nodes[0].line === 2 && first.nodes[0].column === 22 && first.nodes[0].name === 'REDIS_URL' && first.nodes[0].matchKind === 'text', 'Text provenance must point to the matching term, not to the preceding declaration');
        assert(first.nodes[0].excerpt.text.includes('process.env.REDIS_URL'), 'Excerpt must include the actual lookup term');
        assert(first.contentVerified === 1 && first.parsed === 1 && first.filesRefreshed === 1, 'Cold lookup should refresh one file');
        assert(storage.getFileRecord(path.join(root, 'unrelated.ts')) === null && storage.getParserVersion() === null, 'Selective lookup must not index unrelated files or advance the full scanner version');

        const warm = lookup('REDIS_URL');
        assert(warm.contentVerified === 1 && warm.parsed === 0 && warm.filesRefreshed === 0, 'Unchanged lookup must verify one hash without reparsing');

        storage.setParserVersion(PARSER_VERSION);
        storage.db.prepare('UPDATE schema_meta SET value = ? WHERE key = ?').run('old stamp', 'fresh_code_parser:' + file);
        const upgraded = lookup('REDIS_URL');
        assert(upgraded.parsed === 1, 'An obsolete per-file version must override the full scanner version');

        fs.writeFileSync(file, '\nexport function readConfig() { return process.env.REDIS_HOST; }\n');
        fs.utimesSync(file, timestamp, timestamp);
        assert(lookup('REDIS_URL').nodes.length === 0, 'Same-mtime edit must not return stale matches');
        const edited = lookup('REDIS_HOST');
        assert(edited.parsed === 1 && edited.nodes[0].line === 2, 'Same-mtime edit should refresh the matched file');
        assert(storage.getNodesByFile(file).length === 1 && storage.getNodesByFile(file)[0].line === 1, 'Moved declaration must replace its stale cached location');

        fs.renameSync(file, path.join(root, 'renamed.ts'));
        const renamed = lookup('REDIS_HOST');
        assert(renamed.nodes.length === 1 && renamed.nodes[0].file === 'renamed.ts', 'Renamed file should appear at the live path only');
        fs.unlinkSync(path.join(root, 'renamed.ts'));
        const gone = lookup('REDIS_HOST');
        assert(gone.nodes.length === 0 && gone.searchKind === 'none' && gone.contentVerified === 0, 'Deleted file must not survive as a stale index hit');
        assert(JSON.stringify(calls) === JSON.stringify(['value.ts', 'value.ts', 'value.ts', 'renamed.ts']), 'Unexpected parser, scan or linker calls: ' + calls.join(', '));
      } finally {
        Scanner.prototype.scan = scan;
        Linker.prototype.link = link;
        NCAParser.prototype.parseFile = parse;
      }
    });
  });

  test('rg distinguishes process failure from a complete scoped miss', () => {
    withWorktree(({ write, lookup }) => {
      write('source.ts', 'export function marker() {}\n');
      const spawn = childProcess.spawnSync;
      try {
        for (const [processResult, expected] of [
          [{ error: { code: 'ENOENT' }, status: null }, 'missing'],
          [{ error: { code: 'ETIMEDOUT' }, status: null }, 'timeout'],
          [{ error: { code: 'ENOBUFS' }, status: null }, 'output-limit'],
          [{ status: 2, stderr: 'private path or source fragment' }, 'failed'],
        ]) {
          let count = 0;
          childProcess.spawnSync = (command, args, options) => {
            if (command !== 'rg') return spawn(command, args, options);
            count++;
            assert(options.shell === undefined && args.includes('-F') && args.includes('marker'), 'Search must pass a literal as an argument without a shell');
            return { stdout: '', ...processResult };
          };
          const result = lookup('marker');
          assert(result.searchKind === 'none' && result.rgError === expected && result.coverage.status === 'partial', 'Expected explicit rg failure: ' + expected);
          assert(count === 1 && result.contentVerified === 0 && !JSON.stringify(result).includes('private path or source fragment'), 'Failed rg should avoid fallback and suppress raw stderr');
        }
      } finally {
        childProcess.spawnSync = spawn;
      }
      try {
        childProcess.spawnSync = (command, args, options) => {
          if (command === 'git') return { status: 128, stdout: '', stderr: 'private Git error' };
          return spawn(command, args, options);
        };
        const blocked = lookup('marker');
        assert(blocked.nodes.length === 0 && blocked.gitIgnoreError === 'failed' && blocked.coverage.status === 'partial', 'Git ignore errors must fail closed');
        assert(blocked.contentVerified === 0 && !JSON.stringify(blocked).includes('private Git error'), 'Source and raw stderr must stay private when Git ignores cannot be checked');
      } finally {
        childProcess.spawnSync = spawn;
      }
      const miss = lookup('impossible-marker');
      assert(!miss.rgError && miss.coverage.status === 'complete' && miss.searchKind === 'none', 'Normal rg exit 1 should be a complete scoped miss');
    });
  });

  test('rg still returns current snippets after parser fallback and keeps warm coverage partial', () => {
    withWorktree(({ write, lookup }) => {
      write('fallback.ts', '\nexport function getSafeMarker() { return 1; }\n');
      const parse = NCAParser.prototype.parseFile;
      NCAParser.prototype.parseFile = function (file, hash, root, source, options) {
        options.onParseError('parser_error');
        return [];
      };
      try {
        const cold = lookup('getSafeMarker');
        const warm = lookup('getSafeMarker');
        assert(cold.nodes[0].line === 2 && cold.nodes[0].excerpt.text.includes('getSafeMarker'), 'Current source must survive a failed native parse');
        assert(cold.coverage.status === 'partial' && warm.coverage.status === 'partial' && warm.parsed === 0, 'Cached fallback should stay partial without reparsing');
      } finally {
        NCAParser.prototype.parseFile = parse;
      }
    });
  });
};
