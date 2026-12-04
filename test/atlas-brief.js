'use strict';

const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const dist = path.resolve(__dirname, '../dist');

function testAtlasBrief() {
  const project = fs.mkdtempSync(path.join(os.tmpdir(), 'atlas-brief-'));
  const env = { ...process.env, NCA_REGISTRY_PATH: path.join(project, 'registry.json') };
  delete env.NCA_DB_PATH;

  const run = (binary, ...args) => execFileSync(process.execPath, [
    path.join(dist, binary + '.js'),
    ...args,
  ], { cwd: project, env, encoding: 'utf8' });
  const getBrief = binary => JSON.parse(run(binary, 'brief', '--root', project, '--json'));
  const getLinks = note => JSON.parse(run('cli', 'related', note, '--json'));
  const source = path.join(project, 'app.ts');
  const note = path.join(project, 'caveat.md');
  const task = 'Fix settlement';

  try {
    fs.writeFileSync(source, '\nexport function settlement() { return 1; }\n');
    fs.writeFileSync(path.join(project, 'guide.md'), [
      '---', 'summary: Processing guide', '---', '', 'A settlement requires a record.',
    ].join('\n'));
    fs.writeFileSync(note, [
      '---', 'summary: Keep the original date', 'references:', '  symbols: [settlement]',
      '---', '', 'The original date is required.',
    ].join('\n'));

    run('cli', 'scan', project);
    run('atlas-brief', 'task', task);
    assert.match(run('cli', 'task', '--show'), /Current task: Fix settlement/);

    const before = getBrief('cli');
    assert.equal(before.symbols.find(symbol => symbol.name === 'settlement')?.line, 1);
    assert.equal(before.docs[0]?.summary, 'Processing guide');
    assert.equal(before.gotchas[0]?.summary, 'Keep the original date');
    const links = getLinks(note);
    assert.ok(links.symbols.find(symbol => symbol.symbol === 'settlement')?.nodeId);

    fs.writeFileSync(source, '\n\nexport function settlement() { return 2; }\n');
    fs.writeFileSync(note, 'Unindexed replacement contents.');
    run('cli', 'scan', project, '--code-only');
    assert.deepEqual(getLinks(note), links);

    const legacy = getBrief('cli');
    const standalone = getBrief('atlas-brief');
    assert.equal(legacy.symbols.find(symbol => symbol.name === 'settlement')?.line, 2);
    assert.deepEqual(legacy.docs, before.docs);
    assert.deepEqual(legacy.gotchas, before.gotchas);
    const withoutTimestamp = result => ({
      ...result,
      markdown: result.markdown.replace(/\d{4}-\d{2}-\d{2}T[^*]+(?=\*$)/, '<timestamp>'),
    });
    assert.deepEqual(withoutTimestamp(standalone), withoutTimestamp(legacy));
  } finally {
    fs.rmSync(project, { recursive: true, force: true });
  }
}

module.exports = test => {
  test('Atlas Brief shares task and document data with legacy NCA after a code-only rescan', testAtlasBrief);
};

if (require.main === module) {
  require('node:test')('Atlas Brief shares legacy data after a code-only rescan', testAtlasBrief);
}
