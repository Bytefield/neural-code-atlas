const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { loadEventsForInsights } = require('../dist/corpus/insights/loader.js');

module.exports = (test, assert) => {
  test('Trace source selection rejects mismatched and mixed evidence without replacing reports', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'atlas-source-'));
    const input = path.join(root, 'events.jsonl');
    const manifest = path.join(root, 'events.manifest.json');
    const reportDir = path.join(root, '.nca', 'metrics', 'source-boundary', 'insights');
    const env = { ...process.env, HOME: root, USERPROFILE: root };
    const event = source => ({
      event_id: source, schema_version: 'orientation_event_v3', extractor_version: '0.1.0',
      source, source_session_id: 'same-session-id', event_type: 'session_start',
      timestamp: '2026-12-05T00:00:00Z', source_cwd: root,
    });
    try {
      fs.mkdirSync(reportDir, { recursive: true });
      for (const name of ['report.md', 'recommendations.json', 'manifest.json']) {
        fs.writeFileSync(path.join(reportDir, name), 'known-good Claude evidence');
      }
      for (const [source, events] of [
        ['codex_corpus', [event('codex_corpus')]],
        ['codex_corpus', []],
        ['claude_corpus', [event('claude_corpus'), event('codex_corpus')]],
      ]) {
        fs.writeFileSync(input, events.map(value => JSON.stringify(value)).join('\n'));
        fs.writeFileSync(manifest, JSON.stringify({
          source, schema_version: 'orientation_event_v3', extractor_version: '0.1.0',
          phase: 'baseline', sessions_included: 1, cwd_filter_mode: 'main-only',
        }));
        for (const command of ['orientation', 'insights']) {
          let rejected = false;
          try {
            execFileSync(process.execPath, [path.join(__dirname, '../dist/atlas-trace.js'),
              command, '--source', 'claude', '--project', 'source-boundary', '--input', input,
              ...(command === 'orientation' ? ['--phase', 'baseline'] : [])], { env, stdio: 'pipe' });
          } catch (error) {
            assert(error.stderr.toString().includes('outside requested source'), 'Expected source-mismatch rejection');
            rejected = true;
          }
          assert(rejected, 'Accepted data from another source');
        }
        for (const name of ['report.md', 'recommendations.json', 'manifest.json']) {
          assert(fs.readFileSync(path.join(reportDir, name), 'utf8') === 'known-good Claude evidence',
            'Source mismatch replaced an existing report');
        }
      }

      fs.writeFileSync(input, JSON.stringify({ event_id: 'historic', schema_version: 'orientation_event_v2' }));
      fs.writeFileSync(manifest, JSON.stringify({ schema_version: 'orientation_event_v2' }));
      const historical = loadEventsForInsights('source-boundary', root, input, 'claude_corpus');
      assert(historical.events.length === 1, 'Historic pre-source Claude evidence was rejected');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
};
