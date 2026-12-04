'use strict';

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const dist = path.resolve(__dirname, '../dist');
const binaries = ['cli', 'atlas-brief'];

function testDocumentCommands() {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'atlas-brief-documents-'));
  const project = path.join(temp, 'project');
  const unindexed = path.join(temp, 'unindexed');
  const env = { ...process.env, NCA_REGISTRY_PATH: path.join(temp, 'registry.json') };
  delete env.NCA_DB_PATH;

  const invoke = (cwd, binary, ...args) => spawnSync(process.execPath, [
    path.join(dist, binary + '.js'),
    ...args,
  ], { cwd, env, encoding: 'utf8' });
  const run = (binary, ...args) => {
    const result = invoke(project, binary, ...args);
    assert.equal(result.status, 0, [result.error, result.stderr].filter(Boolean).join('\n'));
    return result.stdout;
  };
  const sharedJson = (...args) => {
    const [legacy, standalone] = binaries.map(binary => JSON.parse(run(binary, ...args, '--json')));
    assert.deepEqual(standalone, legacy);
    return standalone;
  };
  const assertFailure = (cwd, binary, message, ...args) => {
    const result = invoke(cwd, binary, ...args);
    assert.equal(result.status, 1, result.stderr);
    assert.ok(result.stderr.includes(message), result.stderr);
  };

  function writeGuide(body) {
    fs.writeFileSync(path.join(project, 'guide.md'), [
      '---', 'type: adr', 'area: billing', 'status: vigente', 'summary: Settlement guide',
      'references:', '  symbols: [settlement, missingCode]', '---', '', body,
    ].join('\n'));
  }

  try {
    fs.mkdirSync(project);
    fs.mkdirSync(unindexed);
    const source = path.join(project, 'app.ts');
    fs.writeFileSync(source, [
      'export function settlement() { return 1; }',
      'export function otherFunction() { return 2; }',
    ].join('\n'));
    writeGuide('Record the original settlement date.');
    fs.writeFileSync(path.join(project, 'draft.md'), [
      '---', 'type: adr', 'area: billing', 'status: borrador',
      'references:', '  symbols: [draftOnly]', '---', '', 'A settlement draft.',
    ].join('\n'));

    run('cli', 'scan', project, '--code-only');
    assert.match(run('atlas-brief', 'vault', 'scan', project, '--dry-run', '--verbose'), /Indexed:\s+0/);
    assert.deepEqual(sharedJson('vault', 'search', 'settlement'), []);
    const scanOutput = run('atlas-brief', 'vault', 'scan', project, '--verbose');
    assert.match(scanOutput, /guide\.md/);
    assert.match(scanOutput, /Indexed:\s+2/);

    const results = sharedJson(
      'vault', 'search', 'settlement', '--root', project,
      '--type', 'adr', '--area', 'billing', '--status', 'vigente', '--limit', '1',
      '--yes', '--docs', project, '--docs', unindexed, '--vault', project,
    );
    assert.equal(results.length, 1);
    assert.equal(results[0].summary, 'Settlement guide');

    const guide = sharedJson('vault', 'get', 'guide.md', '--root', project, '--body');
    assert.equal(guide.id, results[0].id);
    assert.match(guide.body, /Record the original settlement date/);
    const metadata = sharedJson('vault', 'get', guide.id);
    assert.equal(metadata.body, undefined);
    assert.equal(metadata.summary, 'Settlement guide');

    const symbols = sharedJson('related', guide.id, '--root', project);
    assert.equal(symbols.doc, guide.id);
    assert.deepEqual(symbols.symbols.map(entry => entry.symbol), ['missingCode', 'settlement']);
    assert.equal(symbols.symbols[0].nodeId, null);
    assert.match(symbols.symbols[1].nodeId, /app\.ts:settlement$/);
    const references = sharedJson('related', 'settlement');
    assert.equal(references.docs[0].file, guide.path);

    const audit = sharedJson('docs', 'audit', '--root', project);
    assert.equal(audit.totalSymbols, 2);
    assert.equal(audit.documentedCount, 1);
    assert.equal(audit.coveragePct, 50);
    assert.equal(audit.topUndocumented[0].name, 'otherFunction');
    assert.equal(audit.orphanedDocs.length, 1);
    assert.match(audit.orphanedDocs[0].path, /draft\.md$/);
    assert.deepEqual(audit.brokenEdges.map(edge => edge.symbol).sort(), ['draftOnly', 'missingCode']);
    for (const binary of binaries) {
      assert.match(run(binary, 'vault', 'search', 'impossibleTerm'), /No results found/);
      assert.match(run(binary, 'vault', 'get', guide.id), /Settlement guide/);
      assert.match(run(binary, 'related', guide.id), /settlement \[linked\]/);
      assert.match(run(binary, 'docs', 'audit'), /Documented:\s+1\s+\(50%\)/);
      assert.doesNotMatch(run(binary, 'vault', 'search', '--help'), /--from-hook/);
      assertFailure(project, binary, 'Error: note not found: absent', 'vault', 'get', 'absent');
      assertFailure(project, binary, 'Error: path not found:', 'vault', 'scan', path.join(temp, 'absent'));
      for (const [command, arg] of [['search', 'settlement'], ['get', guide.id]]) {
        assertFailure(
          unindexed, binary, 'NCA index not found. Run: nca scan .',
          'vault', command, arg, '--root', project, '--json',
        );
      }
    }

    writeGuide('Record the revised settlement criteria.');
    assert.match(run('cli', 'vault', 'scan', project), /Updated:\s+1/);
    const updated = sharedJson('vault', 'search', 'revised');
    assert.equal(updated[0].id, guide.id);
    assert.deepEqual(sharedJson('related', guide.id), symbols);
    assert.deepEqual(sharedJson('docs', 'audit'), audit);
    assert.equal(fs.existsSync(path.join(unindexed, '.nca', 'nca.db')), false);
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
}

const name = 'Atlas Brief document commands share the legacy vault index and code links';
module.exports = test => test(name, testDocumentCommands);

if (require.main === module) {
  require('node:test')(name, testDocumentCommands);
}
