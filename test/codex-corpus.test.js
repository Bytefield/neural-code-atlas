'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { extractCodex } = require('../dist/corpus/codex-extractor.js');
const { analyze } = require('../dist/corpus/analyzer.js');
const { resolveOutputPath } = require('../dist/corpus/writer.js');

const BASE_TIME = Date.parse('2026-10-12T12:00:00Z');
const PRIVATE = 'fixture content that must never appear in metrics';
const date = seconds => new Date(BASE_TIME + seconds * 1000).toISOString();
const row = (seconds, type, payload) => ({ timestamp: date(seconds), type, payload });
const item = (seconds, itemData) => row(seconds, 'event_msg', { type: 'item_completed', turn_id: 'turn-1', item: itemData });
const response = (seconds, payload) => row(seconds, 'response_item', payload);
const start = (cwd, id = 'main-thread', options = {}) =>
  row(0, 'session_meta', { id, cwd, timestamp: date(0), git: { branch: 'fixture' }, ...options });

function fixture(directory, name, lines) {
  const file = path.join(directory, name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, lines.map(line => typeof line === 'string' ? line : JSON.stringify(line)).join('\n'));
  return file;
}

function inTemp(callback) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'atlas-trace-codex-'));
  try {
    callback(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function options(temp, projectRoot, inputPath, overrides = {}) {
  return {
    projectName: 'fixture', projectRoot, phase: 'baseline',
    metricsHome: temp, inputPath, minEventsThreshold: 1, ...overrides,
  };
}

function readEvents(file) {
  return fs.readFileSync(file, 'utf8').trim().split('\n').map(line => JSON.parse(line));
}

function promptResponse(seconds, id, turnId, text, provenance = 'user', kind = 'user.text') {
  return response(seconds, {
    type: 'message', role: 'user', id,
    content: [{ type: 'input_text', text }],
    internal_chat_message_metadata_passthrough: {
      turn_id: turnId,
      content_item_kinds: [kind],
      content_item_metadata: [{ provenance: { type: provenance } }],
    },
  });
}

function desktop(cwd) {
  return [
    start(cwd),
    row(0, 'turn_context', { cwd, turn_id: 'turn-1' }),
    promptResponse(1, 'response-prompt', 'turn-1', PRIVATE),
    item(1, { type: 'UserMessage', id: 'prompt-1', content: [{ type: 'text', text: PRIVATE }] }),
    response(2, { type: 'custom_tool_call', name: 'exec', call_id: 'wrapper', input: PRIVATE }),
    item(3, {
      type: 'CommandExecution', id: 'shell-1', cwd, command: [PRIVATE], status: 'completed', exit_code: 0,
      parsed_cmd: [{ type: 'read', cmd: PRIVATE, path: 'src/input.ts' }], aggregated_output: PRIVATE,
    }),
    item(4, {
      type: 'McpToolCall', id: 'ask-1', server: 'nca', tool: 'nca_ask', status: 'completed',
      arguments: { query: PRIVATE },
      result: { content: [{ type: 'text', text: `no matches for '${PRIVATE}'` }], isError: false },
    }),
    response(5, { type: 'custom_tool_call_output', call_id: 'wrapper', output: [{ type: 'text', text: PRIVATE }] }),
    response(6, { type: 'function_call', name: 'apply_patch', call_id: 'patch-1', arguments: JSON.stringify({ input: PRIVATE }) }),
    item(7, { type: 'FileChange', id: 'patch-1', status: 'failed', changes: { 'src/out.ts': { unified_diff: PRIVATE } } }),
    response(7, { type: 'function_call_output', call_id: 'patch-1', output: PRIVATE }),
    'malformed row',
    response(8, { type: 'custom_tool_call', name: 'apply_patch', call_id: 'patch-retry', input: PRIVATE }),
    item(9, { type: 'FileChange', id: 'patch-retry', status: 'completed', changes: { 'src/out.ts': { unified_diff: PRIVATE } } }),
    response(10, { type: 'custom_tool_call_output', call_id: 'patch-retry', output: PRIVATE }),
    response(11, { type: 'function_call', name: 'exec_command', call_id: 'unfinished', arguments: PRIVATE }),
    response(12, { type: 'function_call_output', call_id: 'orphan', output: PRIVATE }),
    '{"timestamp":',
  ];
}

module.exports = function runCodexCorpusTests(test) {
  test('Codex desktop rollout uses terminal runtime items once, with private payloads omitted', () => inTemp(temp => {
    const cwd = path.join(temp, 'project');
    const input = fixture(temp, 'rollout.jsonl', desktop(cwd));
    const report = extractCodex(options(temp, cwd, input));
    const serialized = fs.readFileSync(report.outputPath, 'utf8');
    const events = readEvents(report.outputPath);
    assert.equal(report.sessionsIncluded, 1);
    assert.equal(report.subagentReport.byCodexMetadata, 0);
    assert.deepEqual(report.eventCounts, { session_start: 1, user_prompt_submit: 1, post_tool_use: 4 });
    assert.equal(report.codexInput.malformed_lines, 2);
    assert.equal(report.codexInput.unterminated_malformed_lines, 1);
    assert.deepEqual(JSON.parse(fs.readFileSync(report.manifestPath, 'utf8')).codex_input, report.codexInput);
    assert.ok(events.every(e => e.source === 'codex_corpus'));
    assert.equal(new Set(events.map(e => e.event_id)).size, events.length);
    assert.equal(serialized.includes(PRIVATE), false);
    assert.equal(events[1].prompt_length, PRIVATE.length);
    assert.match(events[1].prompt_hash, /^[a-f0-9]{16}$/);
    const tools = events.slice(2);
    assert.deepEqual(tools.map(e => [e.tool_name, e.tool_status]), [
      ['exec_command', 'completed'], ['mcp__nca__nca_ask', 'completed'], ['apply_patch', 'failed'], ['apply_patch', 'completed'],
    ]);
    assert.equal(tools[0].tool_kind, 'read');
    assert.equal(tools[0].file_path, path.join(cwd, 'src', 'input.ts'));
    assert.equal(tools[1].result_class, 'clean_no_match');
    assert.equal(tools[3].timestamp, date(9));
    const analyzed = analyze({ project: 'fixture', phase: 'baseline', inputPath: report.outputPath });
    assert.equal(analyzed.aggregate.sessions_with_write, 1);
    assert.equal(analyzed.sessions[0].first_write_ts, date(9));
    assert.equal(analyzed.sessions[0].pre_edit_read_tools_count, 1);
    assert.equal(analyzed.sessions[0].total_tools_count, 4);

    extractCodex(options(temp, cwd, input));
    assert.equal(fs.readFileSync(report.outputPath, 'utf8'), serialized);
    const failedOnly = extractCodex(options(temp, cwd, input, { until: date(8) }));
    const failedMetrics = analyze({ project: 'fixture', phase: 'baseline', inputPath: failedOnly.outputPath });
    assert.equal(failedMetrics.aggregate.sessions_with_write, 0);
    assert.equal(failedMetrics.no_write_sessions[0].total_tools_count, 3);
  }));

  test('Codex CLI rollout preserves context and reports raw completions conservatively', () => inTemp(temp => {
    const cwd = 'C:\\fixture\\project';
    const input = fixture(temp, 'rollout.jsonl', [
      start(cwd),
      row(1, 'event_msg', { type: 'user_message', message: PRIVATE }),
      response(2, {
        type: 'function_call', name: 'exec_command', call_id: 'command-1',
        arguments: JSON.stringify({ cmd: PRIVATE, workdir: 'c:/FIXTURE/PROJECT/' }),
      }),
      response(4, {
        type: 'function_call_output', call_id: 'command-1',
        output: `Chunk ID: x\nWall time: 0.1 seconds\nProcess exited with code 7\nOutput:\n${PRIVATE}`,
      }),
      response(5, { type: 'function_call', name: 'js', namespace: 'mcp__connector', call_id: 'remote-1', arguments: PRIVATE }),
      response(6, {
        type: 'function_call_output', call_id: 'remote-1',
        output: JSON.stringify({ isError: true, content: [{ type: 'text', text: PRIVATE }] }),
      }),
      response(7, { type: 'custom_tool_call', name: 'exec', call_id: 'exec-1', input: PRIVATE }),
      response(8, { type: 'custom_tool_call_output', call_id: 'exec-1', output: PRIVATE }),
      response(9, { type: 'function_call', name: 'exec_command', call_id: 'command-2', arguments: '{}' }),
      response(10, {
        type: 'function_call_output', call_id: 'command-2',
        output: 'Chunk ID: x\nWall time: 1 second\nProcess running with session ID 23\nOutput:',
      }),
    ]);
    const report = extractCodex(options(temp, '/mnt/c/fixture/project', input, { since: date(2), until: date(8) }));
    const events = readEvents(report.outputPath);
    assert.equal(events[0].timestamp, date(4));
    assert.equal(events[0].source_cwd, 'c:/FIXTURE/PROJECT/');
    assert.deepEqual(events.slice(1).map(e => [e.tool_name, e.tool_status, e.file_path]), [
      ['exec_command', 'failed', null], ['mcp__connector__js', 'failed', null], ['functions.exec', 'unknown', null],
    ]);
    assert.ok(!fs.readFileSync(report.outputPath, 'utf8').includes(PRIVATE));
  }));

  test('Codex scans dated subdirectories and admits linked worktrees without importing unrelated repositories', () => inTemp(temp => {
    const cwd = path.join(temp, 'project');
    const worktree = path.join(temp, 'worktree');
    const unrelated = path.join(temp, 'another-repo');
    const gitDir = path.join(cwd, '.git', 'worktrees', 'feature');
    fs.mkdirSync(gitDir, { recursive: true });
    fs.mkdirSync(worktree);
    fs.writeFileSync(path.join(worktree, '.git'), `gitdir: ${gitDir}\n`);
    fs.writeFileSync(path.join(gitDir, 'commondir'), '../..\n');
    const input = path.join(temp, 'sessions');
    fixture(input, '2026/10/12/main.jsonl', desktop(cwd));
    fixture(input, '2026/10/13/duplicate-main.jsonl', desktop(cwd));
    fixture(input, '2026/10/13/worktree.jsonl', [
      start(worktree, 'worktree-thread'),
      item(1, { type: 'UserMessage', id: 'worktree-prompt', content: [{ type: 'text', text: PRIVATE }] }),
    ]);
    fixture(input, '2026/10/13/agent.jsonl', [
      start(worktree, 'agent-thread', {
        parent_thread_id: 'main-thread',
        session_id: 'main-thread',
        source: { subagent: { thread_spawn: { depth: 1 } } },
      }),
      item(1, { type: 'UserMessage', id: 'agent-prompt', content: [{ type: 'text', text: PRIVATE }] }),
    ]);
    fixture(input, '2026/10/13/foreign.jsonl', [
      start(unrelated, 'foreign-thread'),
      item(1, { type: 'UserMessage', id: 'foreign-prompt', content: [{ type: 'text', text: PRIVATE }] }),
    ]);
    const mainOnly = extractCodex(options(temp, cwd, input, { dryRun: true }));
    assert.equal(mainOnly.sessionsTotal, 4);
    assert.equal(mainOnly.sessionsIncluded, 1);
    assert.equal(mainOnly.exclusionReasons.wrong_cwd, 3);
    assert.equal(mainOnly.outputPath, undefined);
    assert.equal(fs.existsSync(resolveOutputPath('fixture', temp, 'codex_corpus')), false);

    const included = extractCodex(options(temp, cwd, input, { includeWorktrees: true }));
    assert.equal(included.sessionsIncluded, 2);
    assert.equal(included.subagentReport.byCodexMetadata, 1);
    assert.equal(included.exclusionReasons.subagent, 1);
    const events = readEvents(included.outputPath);
    assert.ok(events.some(e => e.source_session_id === 'worktree-thread'));
    assert.ok(events.every(e => e.source_session_id !== 'agent-thread'));
    assert.ok(events.every(e => e.source_session_id !== 'foreign-thread'));
  }));

  test('Codex follows asynchronous exec cell polls without duplicating native completions', () => inTemp(temp => {
    const cwd = path.join(temp, 'project');
    const output = (seconds, callId, text) => response(seconds, {
      type: 'function_call_output', call_id: callId, output: text,
    });
    const exec = (seconds, callId) => response(seconds, {
      type: 'custom_tool_call', name: 'exec', call_id: callId, input: PRIVATE,
    });
    const wait = (seconds, callId, cellId) => response(seconds, {
      type: 'function_call', name: 'wait', call_id: callId, arguments: JSON.stringify({ cell_id: cellId }),
    });
    const numbered = (records, first = 0) => records.map((record, index) => ({ ordinal: first + index, ...record }));
    fixture(temp, 'page-1.jsonl', numbered([
      start(cwd, 'shell-thread', { history_mode: 'paginated' }),
      row(0, 'turn_context', { cwd, turn_id: 'turn-1' }),
      exec(1, 'exec-1'),
      output(2, 'exec-1', 'Script running with cell ID v1:7\nOutput:'),
    ]));
    fixture(temp, 'page-2.jsonl', numbered([
      start(cwd, 'shell-thread', {
        history_mode: 'paginated',
        history_base: { thread_id: 'shell-thread', end_ordinal_exclusive: 4 },
      }),
      wait(3, 'wait-1', 'v1:7'),
      item(4, { type: 'CommandExecution', id: 'command-1', cwd, command: [PRIVATE], status: 'completed', exit_code: 0 }),
      output(5, 'wait-1', PRIVATE),
      exec(6, 'exec-2'),
      output(7, 'exec-2', 'Script running with cell ID v1:8'),
      wait(8, 'wait-2', 'v1:8'),
      output(9, 'wait-2', 'Script running with cell ID v1:8'),
      wait(10, 'wait-3', 'v1:8'),
      output(11, 'wait-3', PRIVATE),
      wait(12, 'unpaired-poll', 'v1:9'),
      output(13, 'unpaired-poll', PRIVATE),
    ], 4));
    const report = extractCodex(options(temp, cwd, temp));
    const tools = readEvents(report.outputPath).filter(e => e.event_type === 'post_tool_use');
    assert.deepEqual(tools.map(e => [e.tool_name, e.timestamp]), [
      ['exec_command', date(4)], ['functions.exec', date(11)],
    ]);
  }));

  test('Codex reconnects paginated desktop rollouts at the recorded ordinal', () => inTemp(temp => {
    const cwd = path.join(temp, 'project');
    const numbered = (ordinal, record) => ({ ordinal, ...record });
    const input = path.join(temp, 'sessions');
    const longPrompt = PRIVATE + '🌳'.repeat(90_000);
    fixture(input, 'page-1.jsonl', [
      numbered(0, start(cwd, 'paged-thread', { history_mode: 'paginated' })),
      numbered(1, item(1, { type: 'UserMessage', id: 'initial-prompt', content: [{ type: 'text', text: longPrompt }] })),
      numbered(2, response(2, { type: 'function_call', name: 'apply_patch', call_id: 'cross-page' })),
      numbered(3, response(3, { type: 'function_call_output', call_id: 'cross-page', status: 'failed', output: PRIVATE })),
      numbered(4, item(8, { type: 'McpToolCall', id: 'obsolete', server: 'fixture', tool: 'obsolete', status: 'failed' })),
    ]);
    fixture(input, 'page-2.jsonl', [
      numbered(3, start(cwd, 'paged-thread', {
        history_mode: 'paginated',
        history_base: { thread_id: 'paged-thread', end_ordinal_exclusive: 3 },
      })),
      numbered(4, response(4, { type: 'function_call_output', call_id: 'cross-page', status: 'completed', output: PRIVATE })),
      numbered(5, item(5, { type: 'McpToolCall', id: 'continuation', server: 'fixture', tool: 'continuation', status: 'completed' })),
    ]);
    const report = extractCodex(options(temp, cwd, input));
    const events = readEvents(report.outputPath);
    assert.equal(report.sessionsTotal, 1);
    assert.equal(events.length, 4);
    assert.equal(events[1].prompt_length, longPrompt.length);
    assert.equal(events[2].tool_name, 'apply_patch');
    assert.equal(events[2].tool_status, 'completed');
    assert.equal(events[2].timestamp, date(4));
    assert.equal(events[3].tool_name, 'mcp__fixture__continuation');
    assert.ok(!fs.readFileSync(report.outputPath, 'utf8').includes(PRIVATE));
  }));

  test('Codex keeps human response fallbacks per turn and classifies nca_fresh lookups as reads', () => inTemp(temp => {
    const cwd = path.join(temp, 'project');
    const file = fixture(temp, 'rollout.jsonl', [
      start(cwd),
      row(0, 'turn_context', { cwd, turn_id: 'turn-1' }),
      promptResponse(1, 'harness', 'turn-1', PRIVATE, 'harness', 'environments.environment_context'),
      promptResponse(2, 'response-1', 'turn-1', PRIVATE),
      item(2, { type: 'UserMessage', id: 'real-1', content: [{ type: 'text', text: PRIVATE }] }),
      row(3, 'turn_context', { cwd, turn_id: 'turn-2' }),
      promptResponse(4, 'response-2', 'turn-2', PRIVATE),
      promptResponse(5, 'agents-md', 'turn-2', PRIVATE, 'agents_md', 'agents_md.instructions'),
      item(6, { type: 'McpToolCall', id: 'lookup', server: 'nca_fresh', tool: 'find_code', status: 'completed' }),
    ]);
    const report = extractCodex(options(temp, cwd, file));
    const events = readEvents(report.outputPath);
    assert.deepEqual(events.filter(e => e.event_type === 'user_prompt_submit').map(e => e.timestamp), [date(2), date(4)]);
    const lookup = events.find(e => e.tool_name === 'mcp__nca_fresh__find_code');
    assert.equal(lookup.tool_kind, 'read');
    assert.equal(lookup.result_class, undefined);
  }));

  test('Codex counts native image prompts once and hashes only their canonical text', () => inTemp(temp => {
    const cwd = path.join(temp, 'project');
    function imageResponse(seconds, id, text) {
      const content = [
        { type: 'input_text', text },
        { type: 'input_text', text: '<image-envelope>' + PRIVATE },
        { type: 'input_image', image_url: PRIVATE },
        { type: 'input_text', text: '</image-envelope>' },
      ];
      return response(seconds, {
        id, type: 'message', role: 'user', content,
        internal_chat_message_metadata_passthrough: {
          turn_id: 'turn-1',
          content_item_kinds: ['user.text', 'user.text', 'user.image', 'user.text'],
          content_item_metadata: content.map(() => ({ provenance: { type: 'user' } })),
        },
      });
    }
    const file = fixture(temp, 'rollout.jsonl', [
      start(cwd),
      imageResponse(1, 'response-image', PRIVATE),
      item(2, { type: 'UserMessage', id: 'native-image', content: [{ type: 'text', text: PRIVATE }, { type: 'local_image', path: PRIVATE }] }),
      imageResponse(3, 'response-image-only', ''),
      item(4, { type: 'UserMessage', id: 'native-image-only', content: [{ type: 'text', text: '' }, { type: 'local_image', path: PRIVATE }] }),
      promptResponse(5, 'unpaired-text', 'turn-2', PRIVATE),
    ]);
    const report = extractCodex(options(temp, cwd, file));
    const prompts = readEvents(report.outputPath).filter(e => e.event_type === 'user_prompt_submit');
    const hash = value => createHash('sha256').update(value).digest('hex').slice(0, 16);
    assert.deepEqual(prompts.map(e => [e.timestamp, e.prompt_length, e.prompt_hash]), [
      [date(2), PRIVATE.length, hash(PRIVATE)],
      [date(4), 0, hash('')],
      [date(5), PRIVATE.length, hash(PRIVATE)],
    ]);
    assert.ok(!fs.readFileSync(report.outputPath, 'utf8').includes(PRIVATE));
  }));

  test('Codex rejects timestamp-free exec streams and force-rewrite stays in its source namespace', () => inTemp(temp => {
    const cwd = path.join(temp, 'project');
    const unsupported = fixture(temp, 'exec.jsonl', [
      { type: 'thread.started', thread_id: 'exec-thread' },
      { type: 'item.completed', item: { type: 'command_execution', id: 'item_1', command: PRIVATE } },
    ]);
    assert.throws(() => extractCodex(options(temp, cwd, unsupported)), /supply the matching Codex rollout JSONL/i);
    const claudeOutput = resolveOutputPath('fixture', temp);
    const codexOutput = resolveOutputPath('fixture', temp, 'codex_corpus');
    fs.mkdirSync(path.dirname(claudeOutput), { recursive: true });
    fs.writeFileSync(claudeOutput, 'existing Claude evidence');
    fs.mkdirSync(path.dirname(codexOutput), { recursive: true });
    fs.writeFileSync(codexOutput, '{"schema_version":"older_schema"}\n');
    const input = fixture(temp, 'rollout.jsonl', desktop(cwd));
    assert.throws(() => extractCodex(options(temp, cwd, input)), /use --force-rewrite/i);
    const report = extractCodex(options(temp, cwd, input, { forceRewrite: true }));
    assert.equal(report.outputPath, codexOutput);
    assert.equal(fs.readFileSync(claudeOutput, 'utf8'), 'existing Claude evidence');
    assert.equal(readEvents(codexOutput)[0].source, 'codex_corpus');
  }));

  test('Codex preserves prior evidence when input cannot yield recognizable activity', () => inTemp(temp => {
    const cwd = path.join(temp, 'project');
    const good = fixture(temp, 'good.jsonl', desktop(cwd));
    const seeded = extractCodex(options(temp, cwd, good));
    const before = [seeded.outputPath, seeded.manifestPath].map(file => fs.readFileSync(file, 'utf8'));
    const incomplete = fixture(temp, 'bad/incomplete.jsonl', [start(cwd), '{"type":"event_msg"']);
    const arbitrary = fixture(temp, 'bad/arbitrary.jsonl', [{ type: 'log', text: PRIVATE }]);
    for (const bad of [incomplete, arbitrary, path.dirname(arbitrary)]) {
      assert.throws(() => extractCodex(options(temp, cwd, bad, { forceRewrite: true })), /no recognizable Codex rollout activity/i);
    }
    assert.throws(() => extractCodex(options(temp, cwd, undefined, { corpusHome: temp })), /Codex input does not exist/i);
    assert.deepEqual(
      [seeded.outputPath, seeded.manifestPath].map(file => fs.readFileSync(file, 'utf8')),
      before,
    );
  }));

  test('Codex preserves nonempty metrics if damaged input empties the selected project', () => inTemp(temp => {
    const cwd = path.join(temp, 'project');
    const unrelated = path.join(temp, 'other');
    const input = path.join(temp, 'rollouts');
    const selected = [start(cwd), item(1, { type: 'UserMessage', id: 'prompt-1', content: [{ type: 'text', text: PRIVATE }] })];
    fixture(input, 'selected.jsonl', selected);
    fixture(input, 'unrelated.jsonl', [
      start(unrelated, 'other-thread'),
      item(1, { type: 'UserMessage', id: 'prompt-2', content: [{ type: 'text', text: PRIVATE }] }),
    ]);
    const seeded = extractCodex(options(temp, cwd, input));
    const before = [seeded.outputPath, seeded.manifestPath].map(file => fs.readFileSync(file, 'utf8'));
    fixture(input, 'selected.jsonl', [start(cwd), '{"type":"event_msg"']);
    assert.throws(() => extractCodex(options(temp, cwd, input, { forceRewrite: true })), /existing Codex metrics were preserved/i);
    assert.deepEqual(
      [seeded.outputPath, seeded.manifestPath].map(file => fs.readFileSync(file, 'utf8')),
      before,
    );
    fixture(input, 'selected.jsonl', selected);
    const empty = extractCodex(options(temp, cwd, input, { since: date(5) }));
    assert.equal(empty.totalEvents, 0);
    assert.equal(fs.readFileSync(seeded.outputPath, 'utf8'), '');
  }));
};
