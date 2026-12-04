'use strict';

const { deepStrictEqual, strictEqual } = require('node:assert');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');

module.exports = function runAtlasTraceTests(test) {
  test('Atlas Trace and legacy corpus commands produce the same reports and files', () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'atlas-trace-'));

    try {
      const projectRoot = path.join(tempDir, 'project');
      fs.mkdirSync(projectRoot);
      const slug = projectRoot.replace(/[^a-zA-Z0-9]/g, '-');
      const corpusDir = path.join(tempDir, '.claude', 'projects', slug);
      fs.mkdirSync(corpusDir, { recursive: true });

      const fixtureName = 'session-regular-001.jsonl';
      const fixturePath = path.join(
        __dirname, 'fixtures', 'corpus', '.claude', 'projects', '-test-project', fixtureName,
      );
      const fixture = fs.readFileSync(fixturePath, 'utf8').trimEnd().split('\n')
        .map(line => JSON.stringify({ ...JSON.parse(line), cwd: projectRoot }))
        .join('\n');
      fs.writeFileSync(path.join(corpusDir, fixtureName), fixture + '\n');

      const metricsDir = path.join(tempDir, '.nca', 'metrics', 'trace-fixture');
      const csvPath = path.join(tempDir, 'orientation.csv');
      const projectArgs = ['--project', 'trace-fixture'];
      const phaseArgs = [...projectArgs, '--phase', 'baseline'];
      const commands = [
        ['extract', ...phaseArgs, '--project-root', projectRoot],
        ['orientation', ...phaseArgs, '--json', '--csv', csvPath, '--include-no-write'],
        ['insights', ...projectArgs],
      ];

      function runWorkflow(entryPoint) {
        const reports = commands.map(args => {
          const result = spawnSync(process.execPath, [...entryPoint, ...args], {
            cwd: projectRoot,
            encoding: 'utf8',
            env: { ...process.env, HOME: tempDir, USERPROFILE: tempDir },
          });
          if (result.error) throw result.error;
          strictEqual(result.status, 0, `${args[0]} failed: ${result.stderr}`);
          return { stdout: result.stdout, stderr: result.stderr };
        });

        const events = fs.readFileSync(path.join(metricsDir, 'orientation-events.jsonl'), 'utf8');
        const { generated_at, started_at, completed_at, ...extractionManifest } = JSON.parse(
          fs.readFileSync(path.join(metricsDir, 'orientation-events.manifest.json'), 'utf8'),
        );
        const { generated_at: insightsGeneratedAt, ...insightsManifest } = JSON.parse(
          fs.readFileSync(path.join(metricsDir, 'insights', 'manifest.json'), 'utf8'),
        );
        return {
          reports,
          events,
          extractionManifest,
          insightsManifest,
          csv: fs.readFileSync(csvPath, 'utf8'),
          markdown: fs.readFileSync(path.join(metricsDir, 'insights', 'report.md'), 'utf8'),
          recommendations: fs.readFileSync(path.join(metricsDir, 'insights', 'recommendations.json'), 'utf8'),
        };
      }

      const standalone = runWorkflow([path.join(ROOT, 'dist', 'atlas-trace.js')]);
      fs.rmSync(metricsDir, { recursive: true });
      fs.unlinkSync(csvPath);
      const legacy = runWorkflow([path.join(ROOT, 'dist', 'cli.js'), 'corpus']);

      strictEqual(standalone.extractionManifest.sessions_included, 1);
      strictEqual(JSON.parse(standalone.reports[1].stdout).aggregate.sessions_with_write, 1);
      deepStrictEqual(standalone, legacy);
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });
};
