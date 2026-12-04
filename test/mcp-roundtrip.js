const { spawn } = require('child_process');
const readline = require('readline');

module.exports = function checkMcpRoundTrip({ mcp, dbPath, timeoutMs = 15000 }) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [mcp], {
      env: { ...process.env, NCA_DB_PATH: dbPath },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const lines = readline.createInterface({ input: child.stdout });
    let stderr = '';
    let expectedId = 1;
    let completed = false;
    let failure = null;
    let shutdownTimer;

    const deadline = setTimeout(() => fail(new Error(`MCP timed out waiting for response id ${expectedId}`)), timeoutMs);
    function fail(error) {
      if (failure) return;
      failure = error;
      clearTimeout(deadline);
      clearTimeout(shutdownTimer);
      child.kill('SIGKILL');
    }
    function send(id, method, params) {
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    }
    function requireResult(condition, message) {
      if (!condition) throw new Error(message);
    }

    child.stderr.on('data', data => { stderr = (stderr + data.toString()).slice(-4000); });
    child.on('error', fail);
    child.stdin.on('error', fail);
    child.on('close', (code, signal) => {
      clearTimeout(deadline);
      clearTimeout(shutdownTimer);
      lines.close();
      if (failure || !completed || code !== 0) {
        reject(new Error(`${failure?.message ?? `MCP exited before a clean completion (code=${code}, signal=${signal})`}\n${stderr}`));
      } else {
        resolve();
      }
    });
    lines.on('line', line => {
      if (failure || completed) return;
      try {
        const response = JSON.parse(line);
        requireResult(response.jsonrpc === '2.0', 'Expected a JSON-RPC 2.0 response');
        requireResult(response.id === expectedId, `Expected MCP response id ${expectedId}, got ${response.id}`);
        requireResult(!response.error, `MCP protocol error: ${JSON.stringify(response.error)}`);
        const result = response.result;
        requireResult(result && !result.isError, `MCP tool returned an error: ${JSON.stringify(result)}`);

        if (expectedId === 1) {
          requireResult(result.serverInfo?.name === 'nca' && result.protocolVersion, 'Expected NCA initialization result');
          child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
          expectedId = 2;
          send(2, 'tools/list');
        } else if (expectedId === 2) {
          const names = result.tools?.map(tool => tool.name) ?? [];
          for (const name of ['nca_ask', 'nca_flow', 'nca_status', 'nca_evolve', 'nca_insights']) {
            requireResult(names.includes(name), `Expected ${name} tool`);
          }
          expectedId = 3;
          send(3, 'tools/call', { name: 'nca_ask', arguments: { query: 'fetchData' } });
        } else if (expectedId === 3) {
          requireResult(/@\w+\.fetchData\{/.test(result.content?.[0]?.text ?? ''), 'Expected the indexed fetchData symbol');
          expectedId = 4;
          send(4, 'tools/call', { name: 'nca_insights', arguments: {} });
        } else {
          requireResult(/^fetchData\|q:[1-9]\d*\|/m.test(result.content?.[0]?.text ?? ''), 'Expected fetchData query usage in insights');
          completed = true;
          clearTimeout(deadline);
          child.stdin.end();
          shutdownTimer = setTimeout(() => fail(new Error('MCP did not exit after stdin EOF')), 3000);
        }
      } catch (error) {
        fail(error);
      }
    });

    send(1, 'initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'nca-integration-test', version: '1' },
    });
  });
};
