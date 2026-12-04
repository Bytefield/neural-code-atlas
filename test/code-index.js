const fs = require('fs');
const os = require('os');
const path = require('path');
const { Storage } = require('../dist/storage.js');
const { Scanner } = require('../dist/scanner.js');
const { refreshCodeIndex, lookupCode } = require('../dist/code-index.js');

module.exports = (test, assert) => {
  test('code index refresh handles edits, deletes, fallback and one-based source lines', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'atlas-code-index-'));
    const storage = new Storage(path.join(root, '.nca', 'nca.db'));
    try {
      const source = path.join(root, 'sample.ts');
      fs.writeFileSync(source, '\nexport function firstSymbol() { return 1; }\n');
      const timestamp = new Date('2026-01-01T00:00:00Z');
      fs.utimesSync(source, timestamp, timestamp);
      refreshCodeIndex(storage, root);
      const first = lookupCode(storage, 'firstSymbol');
      assert(first.nodes.length === 1 && first.nodes[0].line === 2, 'Source lines must be one-based');
      assert(!first.pathFallback, 'Symbol lookup reported path fallback');
      assert(lookupCode(storage, 'sample.ts').pathFallback, 'Expected source path fallback');
      storage.db.prepare('UPDATE nodes SET file = ? WHERE file = ?').run('C:\\work\\nested\\sample.ts', source);
      assert(lookupCode(storage, 'nested/sample.ts').nodes.length === 1, 'Forward-slash fragment missed a Windows path');
      assert(lookupCode(storage, 'nested\\sample.ts').nodes.length === 1, 'Backslash fragment missed a Windows path');
      storage.db.prepare('UPDATE nodes SET file = ?').run(source);
      const beforeEdit = fs.statSync(source);
      fs.writeFileSync(source, 'export function renamedSymbol() { return 222; }\n');
      fs.utimesSync(source, beforeEdit.atime, beforeEdit.mtime);
      assert(Math.floor(fs.statSync(source).mtimeMs) === Math.floor(beforeEdit.mtimeMs), 'Regression fixture must preserve mtime exactly');
      refreshCodeIndex(storage, root);
      assert(lookupCode(storage, 'firstSymbol').nodes.length === 0, 'Old symbol survived rename');
      assert(lookupCode(storage, 'renamedSymbol').nodes[0].line === 1, 'Renamed symbol was not refreshed');
      fs.writeFileSync(source, 'export function watchedSymbol() { return 333; }\n');
      fs.utimesSync(source, beforeEdit.atime, beforeEdit.mtime);
      new Scanner(storage).scanFile(source, root, { verifyContent: true });
      assert(lookupCode(storage, 'watchedSymbol').nodes.length === 1, 'Single-file refresh missed a timestamp-preserving edit');
      fs.unlinkSync(source);
      refreshCodeIndex(storage, root);
      assert(lookupCode(storage, 'renamedSymbol').nodes.length === 0, 'Deleted source survived refresh');
      assert(lookupCode(storage, 'watchedSymbol').nodes.length === 0, 'Deleted watched source survived refresh');
    } finally {
      storage.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test('failed code refresh rolls back partial writes', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'atlas-code-rollback-'));
    const storage = new Storage(path.join(root, '.nca', 'nca.db'));
    const original = Scanner.prototype.scan;
    try {
      const source = path.join(root, 'sample.ts');
      fs.writeFileSync(source, 'export function preservedSymbol() { return 1; }\n');
      refreshCodeIndex(storage, root);
      Scanner.prototype.scan = function () {
        storage.deleteNodesForFile(source);
        return { scanned: 1, skipped: 0, parsed: 0, errors: 1, durationMs: 0 };
      };
      let failed = false;
      try { refreshCodeIndex(storage, root); } catch { failed = true; }
      assert(failed, 'Partial scan was accepted');
      assert(lookupCode(storage, 'preservedSymbol').nodes.length === 1, 'Failed scan lost the last good data');
    } finally {
      Scanner.prototype.scan = original;
      storage.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
};
