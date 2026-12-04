import { Command, Option } from 'commander';
import * as fs from 'fs';
import * as path from 'path';
import { separator, header, formatField, formatStatus, colors } from './format.js';

export function registerTraceCommands(program: Command): void {
  program
    .command('extract')
    .addOption(new Option('--source <source>', 'session source').choices(['claude', 'codex']).default('claude'))
    .option('--input <path>', 'Codex rollout JSONL file or sessions directory')
    .description('Extract orientation events from the Claude Code corpus')
    .requiredOption('--project <name>', 'project name (e.g. synio)')
    .requiredOption('--project-root <path>', 'absolute path to the project root')
    .requiredOption('--phase <phase>', 'experiment phase: baseline or treatment')
    .option('--since <date>', 'include events on or after this ISO date')
    .option('--until <date>', 'include events on or before this ISO date')
    .option('--dry-run', 'count events without writing output')
    .option('--force-rewrite', 'overwrite output even if version differs')
    .option('--include-worktrees', 'include events from git worktrees sharing the same corpus slug')
    .option('--include-subagents', 'include eligible nested Claude subagent records (orientation_event_v4)')
    .option('--min-events <n>', 'minimum real-event threshold per session (default: 5)', '5')
    .action((opts: {
      project: string;
      source: string;
      input?: string;
      projectRoot: string;
      phase: string;
      since?: string;
      until?: string;
      dryRun?: boolean;
      forceRewrite?: boolean;
      includeWorktrees?: boolean;
      includeSubagents?: boolean;
      minEvents: string;
    }) => {
      if (opts.phase !== 'baseline' && opts.phase !== 'treatment') {
        process.stderr.write(`Error: --phase must be 'baseline' or 'treatment'\n`);
        process.exit(1);
      }

      const rootPath = path.resolve(opts.projectRoot);
      if (!fs.existsSync(rootPath)) {
        process.stderr.write(`Error: --project-root not found: ${rootPath}\n`);
        process.exit(1);
      }

      if (opts.input && opts.source !== 'codex') {
        process.stderr.write('Error: extract --input requires --source codex\n');
        process.exit(1);
      }
      if (opts.includeSubagents && opts.source === 'codex') {
        process.stderr.write('Error: --include-subagents currently requires --source claude\n');
        process.exit(1);
      }
      const runExtract = opts.source === 'codex'
        ? (require('./corpus/codex-extractor.js') as typeof import('./corpus/codex-extractor.js')).extractCodex
        : (require('./corpus/index.js') as typeof import('./corpus/index.js')).extract;

      let report: ReturnType<typeof runExtract>;
      try {
        report = runExtract({
          projectName: opts.project,
          ...(opts.source === 'codex' ? { inputPath: opts.input } : {}),
          projectRoot: rootPath,
          phase: opts.phase as 'baseline' | 'treatment',
          since: opts.since,
          until: opts.until,
          dryRun: opts.dryRun ?? false,
          forceRewrite: opts.forceRewrite ?? false,
          includeWorktrees: opts.includeWorktrees ?? false,
          includeSubagents: opts.includeSubagents ?? false,
          minEventsThreshold: Math.max(1, parseInt(opts.minEvents, 10) || 5),
        });
      } catch (err) {
        process.stderr.write(`Error: ${(err as Error).message}\n`);
        process.exit(1);
      }

      const tag = `NCA|corpus_extract|project:${opts.project}|phase:${opts.phase}${opts.dryRun ? '|dry-run' : ''}`;
      const lines: string[] = [
        formatStatus(tag),
        separator(),
        '  ' + header('CORPUS EXTRACT' + (opts.dryRun ? ' [DRY-RUN]' : '')),
        separator(),
        '  ' + formatField('project', opts.project),
        '  ' + formatField('slug', report.slug),
        '  ' + formatField('phase', opts.phase),
        '  ' + formatField('project-root', rootPath),
        '  ' + formatField('corpus-dir', report.corpusDir),
        '',
        '  ' + header('Sessions'),
        '  ' + formatField('total', report.sessionsTotal),
        '  ' + formatField('included', report.sessionsIncluded),
        '  ' + formatField('excluded', report.sessionsExcluded),
      ];

      for (const [reason, count] of Object.entries(report.exclusionReasons)) {
        lines.push('  ' + formatField(`  ↳ ${reason}`, count));
      }

      lines.push('');
      lines.push('  ' + header('Events'));
      lines.push('  ' + formatField('cwd_filter', report.cwdFilterMode));
      lines.push('  ' + formatField('session_start', report.eventCounts.session_start));
      lines.push('  ' + formatField('user_prompt_submit', report.eventCounts.user_prompt_submit));
      lines.push('  ' + formatField('post_tool_use', report.eventCounts.post_tool_use));
      lines.push('  ' + formatField('TOTAL', report.totalEvents));

      if (report.temporalRange.earliest) {
        lines.push('');
        lines.push('  ' + header('Temporal Range'));
        lines.push('  ' + formatField('earliest', report.temporalRange.earliest));
        lines.push('  ' + formatField('latest', report.temporalRange.latest ?? '—'));
      }

      const sr = report.subagentReport;
      lines.push('');
      lines.push('  ' + header('Subagent Detection'));
      lines.push('  ' + formatField('agent-* prefix', sr.byFilenamePrefix));
      lines.push('  ' + formatField('isSidechain=true', sr.byIsSidechain));
      lines.push('  ' + formatField('both signals', sr.both));
      lines.push('  ' + formatField('conflicts', sr.conflicts.length));
      if (sr.conflicts.length > 0) {
        lines.push('');
        lines.push('  ' + colors.yellow + 'CONFLICTS (signals disagree):' + colors.reset);
        for (const c of sr.conflicts) {
          lines.push(`    • ${c.sessionId.slice(0, 8)}… agent-prefix:${c.hasAgentPrefix} isSidechain:${c.hasIsSidechain}`);
        }
      }

      if (report.codexInput) {
        lines.push('');
        lines.push('  ' + header('CODEX INPUT COVERAGE'));
        for (const [name, count] of Object.entries(report.codexInput)) {
          lines.push('  ' + formatField(name, count));
        }
      }

      if (report.nested) {
        lines.push('');
        lines.push('  ' + header('Nested (subagents)'));
        lines.push('  ' + formatField('nested_seen', report.nested.nestedSeen));
        lines.push('  ' + formatField('nested_included', report.nested.nestedIncluded));
        lines.push('  ' + formatField('orphan_nested', report.nested.orphanNested));
        lines.push('  ' + formatField('parent_ineligible', report.nested.parentIneligible));
        lines.push('  ' + formatField('nested nca_ask tool_use', report.nested.nestedNcaAskToolUse));
      }

      if (!opts.dryRun && report.outputPath) {
        lines.push('');
        lines.push('  ' + header('Output'));
        lines.push('  ' + formatField('events', report.outputPath));
        lines.push('  ' + formatField('manifest', report.manifestPath ?? '—'));
      }

      lines.push(separator());
      process.stdout.write(lines.join('\n') + '\n');
    });

  program
    .command('orientation')
    .addOption(new Option('--source <source>', 'session source').choices(['claude', 'codex']).default('claude'))
    .description('Compute pre-edit exploration proxy metrics from orientation events')
    .requiredOption('--project <name>', 'project name (e.g. synio)')
    .requiredOption('--phase <phase>', 'experiment phase: baseline or treatment')
    .option('--input <path>', 'explicit path to orientation-events.jsonl')
    .option('--json', 'machine-readable JSON output')
    .option('--csv <path>', 'export per-session metrics to CSV file')
    .option('--include-no-write', 'include no-write sessions in the output (not in aggregates)')
    .option('--diagnostic-threshold <n>', 'min total tools for a no-write session to count as diagnostic (v1 default, not universal)', '10')
    .action((opts: {
      project: string;
      source: string;
      phase: string;
      input?: string;
      json?: boolean;
      csv?: string;
      includeNoWrite?: boolean;
      diagnosticThreshold: string;
    }) => {
      if (opts.phase !== 'baseline' && opts.phase !== 'treatment') {
        process.stderr.write(`Error: --phase must be 'baseline' or 'treatment'\n`);
        process.exit(1);
      }

      const {
        analyze: runAnalyze,
        toCSV,
      } = require('./corpus/index.js') as typeof import('./corpus/index.js');

      const diagnosticThreshold = Math.max(0, parseInt(opts.diagnosticThreshold, 10) || 10);

      let report: ReturnType<typeof runAnalyze>;
      try {
        report = runAnalyze({
          project: opts.project,
          phase: opts.phase as 'baseline' | 'treatment',
          source: opts.source === 'codex' ? 'codex_corpus' : 'claude_corpus',
          inputPath: opts.input,
          diagnosticThreshold,
        });
      } catch (err) {
        process.stderr.write(`Error: ${(err as Error).message}\n`);
        process.exit(1);
      }

      // CSV export (always includes no-write sessions if flag is set)
      if (opts.csv) {
        const allSessions = opts.includeNoWrite
          ? [...report.sessions, ...report.no_write_sessions]
          : report.sessions;
        fs.writeFileSync(path.resolve(opts.csv), toCSV(allSessions), 'utf-8');
        process.stderr.write(`CSV written to ${opts.csv}\n`);
      }

      if (opts.json) {
        const output = {
          dataset_path: report.dataset_path,
          ...(opts.source === 'codex' ? { source: 'codex_corpus', attribution: 'session_cwd' } : {}),
          schema_version: report.schema_version,
          extractor_version: report.extractor_version,
          phase: report.phase,
          cwd_filter_mode: report.cwd_filter_mode,
          proxy_metric: 'pre_edit_exploration_cost_v1',
          diagnostic_threshold: report.diagnostic_threshold,
          diagnostic_threshold_note: 'v1 decision, not a universal truth — configurable via --diagnostic-threshold',
          aggregate: report.aggregate,
          diagnostic_aggregate: report.diagnostic_aggregate,
          noise_summary: report.noise_summary,
          sessions: report.sessions,
          ...(opts.includeNoWrite
            ? {
              no_write_sessions: report.no_write_sessions,
              diagnostic_sessions: report.diagnostic_sessions,
              noise_sessions: report.noise_sessions,
            }
            : {}),
        };
        process.stdout.write(JSON.stringify(output, null, 2) + '\n');
        return;
      }

      const { agg } = { agg: report.aggregate };
      const fmt = (n: number | null, unit = '') =>
        n === null ? '—' : (Number.isInteger(n) ? String(n) : n.toFixed(1)) + unit;

      const lines: string[] = [
        formatStatus(`NCA|corpus_orientation|project:${opts.project}|phase:${opts.phase}`),
        separator(),
        '  ' + header('ORIENTATION PROXY METRICS — PRE-EDIT EXPLORATION COST'),
        '  ' + colors.yellow + '⚠ proxy metric v1, not semantic orientation classifier' + colors.reset,
        separator(),
        '  ' + formatField('dataset', report.dataset_path),
        '  ' + formatField('schema', report.schema_version),
        '  ' + formatField('extractor', report.extractor_version),
        '  ' + formatField('phase', report.phase),
        '  ' + formatField('scope', `${report.cwd_filter_mode}  [cwd_filter_mode from manifest]`),
        '',
        '  ' + header('Sessions'),
        '  ' + formatField('total', agg.sessions_total),
        '  ' + formatField('with_write', agg.sessions_with_write),
        '  ' + formatField('without_write', agg.sessions_without_write),
        '',
        '  ' + header('Pre-edit read tools  (Read / Grep / Glob / LS before first write)'),
        '  ' + formatField('median', fmt(agg.median_pre_edit_read_tools)),
        '  ' + formatField('p75', fmt(agg.p75_pre_edit_read_tools)),
        '  ' + formatField('mean', fmt(agg.mean_pre_edit_read_tools)),
        '',
        '  ' + header('Pre-edit all tools  (all post_tool_use before first write)'),
        '  ' + formatField('median', fmt(agg.median_pre_edit_all_tools)),
        '  ' + formatField('p75', fmt(agg.p75_pre_edit_all_tools)),
        '  ' + formatField('mean', fmt(agg.mean_pre_edit_all_tools)),
        '',
        '  ' + header('Time to first write'),
        '  ' + formatField('median', fmt(agg.median_time_to_first_write_ms, 'ms')),
        '  ' + formatField('p75', fmt(agg.p75_time_to_first_write_ms, 'ms')),
      ];

      if (agg.top_10_sessions_by_pre_edit_read_tools.length > 0) {
        lines.push('');
        lines.push('  ' + header('Top sessions by pre_edit_read_tools'));
        for (const s of agg.top_10_sessions_by_pre_edit_read_tools) {
          const id = s.source_session_id.slice(0, 16);
          lines.push(
            `    ${id}…  read:${s.pre_edit_read_tools_count}  all:${s.pre_edit_all_tools_count}` +
            `  ttfw:${fmt(s.time_to_first_write_ms, 'ms')}`,
          );
        }
      }

      // ─── Carril B — diagnostic sessions (no write, real orientation activity) ──

      const dagg = report.diagnostic_aggregate;
      lines.push('');
      lines.push(separator());
      lines.push('  ' + header('CARRIL B — DIAGNOSTIC SESSIONS (no write, total_tools >= threshold)'));
      lines.push(
        '  ' + colors.yellow +
        `⚠ diagnostic_threshold = ${report.diagnostic_threshold}  [v1 decision, not a universal truth — see --diagnostic-threshold]` +
        colors.reset,
      );
      lines.push(separator());
      lines.push('  ' + formatField('sessions', dagg.sessions_total));
      lines.push('');
      lines.push('  ' + header('total_tools'));
      lines.push('  ' + formatField('median', fmt(dagg.median_total_tools)));
      lines.push('  ' + formatField('p75', fmt(dagg.p75_total_tools)));
      lines.push('  ' + formatField('mean', fmt(dagg.mean_total_tools)));
      lines.push('');
      lines.push('  ' + header('read_tools_total  (Read / Grep / Glob / LS)'));
      lines.push('  ' + formatField('median', fmt(dagg.median_read_tools_total)));
      lines.push('  ' + formatField('p75', fmt(dagg.p75_read_tools_total)));
      lines.push('');
      lines.push('  ' + header('bash_tools_total  (measured apart from read — Bash dominates here)'));
      lines.push('  ' + formatField('median', fmt(dagg.median_bash_tools_total)));
      lines.push('  ' + formatField('p75', fmt(dagg.p75_bash_tools_total)));
      lines.push('');
      lines.push('  ' + header('session_duration'));
      lines.push('  ' + formatField('median', fmt(dagg.median_session_duration_ms, 'ms')));
      lines.push('  ' + formatField('p75', fmt(dagg.p75_session_duration_ms, 'ms')));

      if (dagg.top_tools.length > 0) {
        lines.push('');
        lines.push('  ' + header('Top tools (aggregated across diagnostic sessions)'));
        for (const t of dagg.top_tools) {
          lines.push(`    ${t.tool_name}: ${t.count}`);
        }
      }

      if (dagg.top_10_diagnostic_sessions_by_total_tools.length > 0) {
        lines.push('');
        lines.push('  ' + header('top_10_diagnostic_sessions_by_total_tools  (validates these are real work, not artifacts)'));
        for (const s of dagg.top_10_diagnostic_sessions_by_total_tools) {
          const id = s.source_session_id.slice(0, 16);
          lines.push(
            `    ${id}…  total:${s.total_tools_count}  read:${s.read_tools_count}` +
            `  bash:${s.bash_tools_count}  duration:${fmt(s.session_duration_ms, 'ms')}`,
          );
        }
      }

      // ─── Noise population (excluded from both tracks) ───────────────────────────

      const noise = report.noise_summary;
      lines.push('');
      lines.push(separator());
      lines.push('  ' + header('NOISE SESSIONS (no write, total_tools < threshold — excluded from both carriles)'));
      lines.push(separator());
      lines.push('  ' + formatField('sessions', noise.sessions_total));
      lines.push('  ' + formatField('excluded_from_write_track', String(noise.excluded_from_write_track)));
      lines.push('  ' + formatField('excluded_from_diagnostic_track', String(noise.excluded_from_diagnostic_track)));
      lines.push('');
      lines.push(
        '  ' + colors.yellow +
        `⚠ subagent-like signal (informative only, not a filter, not proof): ` +
        `${noise.subagent_like_sessions_count}/${noise.sessions_total} noise sessions have StructuredOutput > 0` +
        colors.reset,
      );
      lines.push('  ' + noise.subagent_like_note);

      if (opts.includeNoWrite && report.no_write_sessions.length > 0) {
        lines.push('');
        lines.push('  ' + header('No-write sessions (raw, excluded from write-track aggregates)'));
        lines.push('  ' + formatField('count', report.no_write_sessions.length));
      }

      lines.push(separator());
      process.stdout.write(lines.join('\n') + '\n');
    });

  program
    .command('insights')
    .addOption(new Option('--source <source>', 'session source').choices(['claude', 'codex']).default('claude'))
    .description('Derive dont_build/do/fix recommendations from orientation events (Phase B v1)')
    .requiredOption('--project <name>', 'project name (e.g. synio)')
    .option('--input <path>', 'explicit path to orientation-events.jsonl')
    .action((opts: { project: string; source: string; input?: string }) => {
      const {
        loadEventsForInsights,
        computeInsights,
        renderInsightsMarkdown,
        resolveInsightsDir,
      } = require('./corpus/index.js') as typeof import('./corpus/index.js');

      let loaded: ReturnType<typeof loadEventsForInsights>;
      try {
        loaded = loadEventsForInsights(opts.project, undefined, opts.input, opts.source === 'codex' ? 'codex_corpus' : 'claude_corpus');
      } catch (err) {
        process.stderr.write(`Error: ${(err as Error).message}\n`);
        process.exit(1);
      }

      const scope = loaded.manifest.cwd_filter_mode
        ? `${opts.project}/${loaded.manifest.cwd_filter_mode}`
        : opts.project;
      const recommendations = computeInsights(loaded.events, {
        projectId: opts.project,
        cwdFilterMode: loaded.manifest.cwd_filter_mode,
      });
      const markdown = renderInsightsMarkdown(recommendations, {
        project: opts.project,
        scope,
        methodologyVersion: recommendations[0]?.methodology_version ?? '1',
        vocabularyVersion: recommendations[0]?.vocabulary_version ?? 1,
      }) + (opts.source === 'codex'
        ? '\nCodex observations are scoped to recorded session cwd. Recommendation thresholds were calibrated on the Claude corpus; cross-client calibration is pending.\n'
        : '');

      const outDir = resolveInsightsDir(opts.project, undefined, opts.source === 'codex' ? 'codex_corpus' : 'claude_corpus');
      fs.mkdirSync(outDir, { recursive: true });
      const reportPath = path.join(outDir, 'report.md');
      const recommendationsPath = path.join(outDir, 'recommendations.json');
      const manifestPath = path.join(outDir, 'manifest.json');
      fs.writeFileSync(reportPath, markdown, 'utf-8');
      fs.writeFileSync(recommendationsPath, JSON.stringify(recommendations, null, 2) + '\n', 'utf-8');
      fs.writeFileSync(manifestPath, JSON.stringify({
        project: opts.project,
        ...(opts.source === 'codex' ? { source: 'codex_corpus', attribution: 'session_cwd', calibration: 'pending' } : {}),
        source_jsonl: loaded.jsonlPath,
        source_schema_version: loaded.manifest.schema_version,
        events_seen: loaded.events.length,
        generated_at: new Date().toISOString(),
      }, null, 2) + '\n', 'utf-8');

      const lines: string[] = [
        formatStatus(`NCA|corpus_insights|project:${opts.project}`),
        separator(),
        '  ' + header('CORPUS INSIGHTS — RECOMMENDATIONS'),
        separator(),
        '  ' + formatField('project', opts.project),
        '  ' + formatField('scope', scope),
        '  ' + formatField('source', loaded.jsonlPath),
        '  ' + formatField('source_schema', loaded.manifest.schema_version),
        '',
      ];
      if (opts.source === 'codex') {
        lines.push('  Codex metrics describe session-cwd activity; cross-client recommendation calibration is pending.');
      }
      for (const rec of recommendations) {
        lines.push(`  ${rec.type.toUpperCase()}  ${rec.target}  (${rec.rule})`);
        lines.push(`    value=${rec.value ?? '—'} threshold=${rec.threshold ?? '—'} evidence_level=${rec.evidence_level}`);
      }
      lines.push('');
      lines.push('  ' + header('Output'));
      lines.push('  ' + formatField('report', reportPath));
      lines.push('  ' + formatField('recommendations', recommendationsPath));
      lines.push('  ' + formatField('manifest', manifestPath));
      lines.push(separator());
      process.stdout.write(lines.join('\n') + '\n');
    });
}
