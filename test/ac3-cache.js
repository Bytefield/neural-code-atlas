'use strict';

const { deepStrictEqual } = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { performance } = require('node:perf_hooks');
const Database = require('better-sqlite3');

const cli = path.join(__dirname, '../dist/cli.js');

module.exports = function registerCacheTest(test, assert) {
  test('AC3 reuses cached files and reparses only the changed source', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nca-ac3-'));
    const dbPath = path.join(root, '.nca', 'nca.db');
    const env = { ...process.env, NCA_DB_PATH: dbPath, NCA_REGISTRY_PATH: path.join(root, 'registry.json') };
    const source = path.join(root, 'app.ts');
    const originalContent = 'export function original() { return 1; }\n';
    const changedContent = 'export function replacement() { return 2; }\n';

    function scan(stage, expectedStats) {
      const start = performance.now();
      const output = execFileSync(process.execPath, [cli, 'scan', root, '--verbose'], {
        env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
      });
      const wallMs = Math.round(performance.now() - start);
      const match = output.match(/^NCA\|scan\|scanned:(\d+)\|parsed:(\d+)\|skipped:(\d+)\|errors:(\d+)\|ms:(\d+)$/m);
      assert(match && output.includes('NCA|scan_complete'), `${stage} scan did not complete with stats: ${output}`);
      const [scanned, parsed, skipped, errors, scannerMs] = match.slice(1).map(Number);
      console.log(`        AC3 ${stage}: ${wallMs} ms wall, ${scannerMs} ms scanner, ${parsed}/${scanned} files parsed`);
      deepStrictEqual({ scanned, parsed, skipped, errors }, expectedStats, `${stage} scan counts`);
    }

    function readIndex() {
      const db = new Database(dbPath, { readonly: true });
      try {
        return {
          files: db.prepare('SELECT sha256 FROM file_index ORDER BY path').all(),
          nodes: db.prepare('SELECT id, name, sha256 FROM nodes ORDER BY name').all(),
        };
      } finally {
        db.close();
      }
    }

    try {
      fs.writeFileSync(source, originalContent);
      fs.writeFileSync(path.join(root, 'stable.ts'), 'export function stable() { return 3; }\n');
      const originalTime = fs.statSync(source).mtimeMs / 1000;
      scan('cold', { scanned: 2, parsed: 2, skipped: 0, errors: 0 });
      const cold = readIndex();
      deepStrictEqual(cold.nodes.map(({ name }) => name), ['original', 'stable']);
      deepStrictEqual(cold.files[0], { sha256: createHash('sha256').update(originalContent).digest('hex') });
      assert(cold.files.length === 2, 'Expected both fixture files in the persisted index');

      scan('warm', { scanned: 2, parsed: 0, skipped: 2, errors: 0 });
      deepStrictEqual(readIndex(), cold, 'Warm scan should preserve indexed IDs and hashes');

      fs.writeFileSync(source, changedContent);
      fs.utimesSync(source, originalTime + 10, originalTime + 10);
      scan('edited', { scanned: 2, parsed: 1, skipped: 1, errors: 0 });
      const edited = readIndex();
      deepStrictEqual(edited.nodes.map(({ name }) => name), ['replacement', 'stable']);
      deepStrictEqual(edited.nodes[1], cold.nodes[1], 'Unchanged node should retain its ID and hash');
      deepStrictEqual(edited.files, [
        { sha256: createHash('sha256').update(changedContent).digest('hex') },
        cold.files[1],
      ]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
};
