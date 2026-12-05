const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync, execFileSync } = require('child_process');

module.exports = (test, assert) => {
  test('fresh MCP entry point falls back to live source and returns bounded excerpts', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'atlas-fresh-mcp-'));
    try {
      execFileSync('git', ['init', '-q', root]);
      execFileSync('git', ['-C', root, 'config', 'remote.origin.url', 'https://example.test/fixture.git']);
      const source = path.join(root, 'settings.ts');
      fs.writeFileSync(source, 'export const SAMPLE_CONNECTION_URL = "first-value";\n');
      const requests = [
        { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} },
        { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
        { jsonrpc: '2.0', id: 3, method: 'tools/call', params: {
          name: 'find_code', arguments: { worktree: root, query: 'SAMPLE_CONNECTION_URL' },
        } },
      ];
      function lookup() {
        const child = spawnSync(process.execPath, [path.join(__dirname, '../dist/cli.js'), 'mcp', '--fresh-code'], {
          input: requests.map(q => JSON.stringify(q)).join('\n') + '\n',
          encoding: 'utf8', timeout: 15000, maxBuffer: 200000,
          env: { ...process.env, NCA_FRESH_REMOTE: 'https://example.test/fixture.git' },
        });
        assert(!child.error && child.status === 0, `Fresh MCP failed: ${child.error || child.stderr}`);
        const responses = child.stdout.trim().split('\n').map(line => JSON.parse(line));
        assert(responses.length === 3, 'Expected initialize, tools and lookup responses');
        assert(responses[1].result.tools.length === 1 && responses[1].result.tools[0].name === 'find_code', 'Fresh tool not exposed');
        assert(!responses[2].error && !responses[2].result.isError, 'Fresh tool returned an error');
        assert(Buffer.byteLength(JSON.stringify(responses[2]), 'utf8') <= 12000, 'Serialized MCP frame exceeded the response budget');
        const text = responses[2].result.content[0].text;
        assert(text.length <= 12000, 'Fresh MCP result exceeded the serialized response budget');
        return JSON.parse(text);
      }
      const first = lookup();
      assert(first.searchKind === 'source', 'Expected live rg source search');
      assert(first.contentVerified === 1 && first.filesRefreshed <= 1, 'Expected only the matched source file to be verified');
      assert(first.nodes.some(n => n.file === 'settings.ts' && n.line === 1 && n.excerpt.text.includes('first-value')), 'Missing current-source excerpt');
      assert(typeof first.skippedFiles === 'number', 'Legacy skippedFiles field missing');
      const before = fs.statSync(source);
      fs.writeFileSync(source, 'export const SAMPLE_CONNECTION_URL = "newer-value";\n');
      fs.utimesSync(source, before.atime, before.mtime);
      const edited = lookup();
      assert(edited.nodes.some(n => n.excerpt.text.includes('newer-value')), 'Fresh MCP returned an old excerpt after same-mtime edit');
      assert(!JSON.stringify(edited.nodes).includes('first-value'), 'Old source survived the edit');
      const warm = lookup();
      assert(warm.parsed === 0 && warm.contentVerified === 1, 'Warm lookup must reuse unchanged structural data after verifying matched content');
      const longLine = '// ' + '\\'.repeat(250) + 'SAMPLE_CONNECTION_URL' + '"'.repeat(250) + '\n';
      for (let index = 0; index < 8; index++) {
        fs.writeFileSync(path.join(root, `long-${index}.ts`), longLine.repeat(24));
      }
      const bounded = lookup();
      assert(bounded.truncated && bounded.nodes.length > 0 && bounded.nodes.length <= 5, 'Expected bounded excerpts for many long matches');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
};
