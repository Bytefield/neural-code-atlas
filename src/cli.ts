#!/usr/bin/env node

import { Command, Option } from 'commander';
import { collect, ensureIndexed } from './cli-setup.js';
import * as path from 'path';
import * as fs from 'fs';
import { Storage, resolveDbPath } from './storage.js';
import { Scanner } from './scanner.js';
import { Linker } from './linker.js';
import { ContextExpander, buildQueryJSON } from './context.js';
import { FlowDetector } from './flow.js';
import { Evolver } from './evolve.js';
import { separator, header, formatField, formatStatus, colors } from './format.js';
import { registerProject } from './registry.js';
import { generateSkill } from './skill.js';
import { refreshCodeIndex, lookupCode } from './code-index.js';
import { registerTraceCommands } from './trace-commands.js';
import { registerBriefCommands } from './brief/commands.js';

// Directories excluded from markdown scanning — mirrors DEFAULT_EXCLUDED_DIRS in scanner.ts
const PROJECT_MD_EXCLUDED_DIRS = new Set([
  'node_modules', '.git', 'dist', 'build', '.next', '.nuxt', '.svelte-kit',
  'coverage', '__pycache__', '.mypy_cache', '.pytest_cache', '.tox',
  '.nca', 'vendor', '.venv', 'venv', 'env',
]);

// Read version from package.json so it never needs manual updates
const { version: PKG_VERSION } = require('../package.json') as { version: string };

// ─── helpers ─────────────────────────────────────────────────────────────────

const program = new Command();

program
  .name('nca')
  .description('Neural Code Atlas — local semantic index for codebases')
  .version(PKG_VERSION);

// ─── mcp ────────────────────────────────────────────────────────────────────
program
  .command('mcp')
  .description('Run MCP server (stdio JSON-RPC) for Claude Code integration')
  .option('--fresh-code', 'refresh the requested Git worktree and return code matches with bounded source excerpts')
  .action(() => {
    require('./mcp.js');
  });

// ─── scan ────────────────────────────────────────────────────────────────────
program
  .command('scan [path]')
  .description('Scan a directory and build/update the NCA index')
  .option('-v, --verbose', 'verbose output')
  .option('--code-only', 'skip Markdown indexing and skill generation')
  .action(async (scanPath: string | undefined, opts: { verbose?: boolean; codeOnly?: boolean }) => {
    const rawPath = path.resolve(scanPath ?? process.cwd());

    if (!fs.existsSync(rawPath)) {
      process.stderr.write(`Error: path not found: ${rawPath}\n`);
      process.exit(1);
    }

    const rootPath = fs.realpathSync(rawPath);

    const dbPath = resolveDbPath(rootPath);
    const storage = new Storage(dbPath);
    const scanner = new Scanner(storage);

    if (opts.verbose) process.stdout.write(`NCA|scan|root:${rootPath}\n`);

    const result = opts.codeOnly ? refreshCodeIndex(storage, rootPath) : scanner.scan(rootPath);

    if (opts.verbose) {
      process.stdout.write(
        `NCA|scan|scanned:${result.scanned}|parsed:${result.parsed}|skipped:${result.skipped}|errors:${result.errors}|ms:${result.durationMs}\n`
      );
    }

    if (!opts.codeOnly) new Linker(storage).link(rootPath);

    const detector = new FlowDetector(storage);
    detector.detectAll();

    if (!opts.codeOnly) {
      const { VaultScanner } = require('./vault/scanner.js') as typeof import('./vault/scanner.js');
      const vaultScanner = new VaultScanner(storage.db, storage);
      await vaultScanner.scan(rootPath, { excludedDirNames: PROJECT_MD_EXCLUDED_DIRS, quiet: true });
    }

    const stats = storage.stats();
    const scanTag = `NCA|scan_complete|files:${stats.files}|nodes:${stats.nodes}|flows:${stats.flows}|notes:${stats.notes}|ms:${result.durationMs}`;
    const scanLines = [
      formatStatus(scanTag),
      separator(),
      '  ' + header('SCAN COMPLETE'),
      separator(),
      '  ' + formatField('nodes', stats.nodes),
      '  ' + formatField('files', stats.files),
      '  ' + formatField('flows', stats.flows),
      '  ' + formatField('notes', stats.notes),
      '  ' + formatField('duration', `${result.durationMs}ms`),
      separator(),
    ];
    process.stdout.write(scanLines.join('\n') + '\n');

    if (!opts.codeOnly) {
      const skillContent = generateSkill(dbPath);
      const skillPath = path.join(path.dirname(dbPath), 'SKILL.md');
      fs.writeFileSync(skillPath, skillContent, 'utf-8');
    }

    storage.close();
    registerProject(rootPath);
  });

// ─── ask ─────────────────────────────────────────────────────────────────────
program
  .command('ask <query...>')
  .description('Query the NCA semantic index')
  .option('-p, --path <path>', 'project root path (defaults to cwd)')
  .option('--json', 'output structured JSON')
  .option('--code-only', 'return matching source locations without graph expansion or usage tracking')
  .option('--yes', 'accept all defaults without prompting')
  .option('--docs <path>', 'add a doc source (repeatable)', collect, [])
  .option('--vault <path>', 'add an external vault path')
  .addOption(new Option('--from-hook', 'called from SessionStart hook (internal use)').hideHelp())
  .action((queryParts: string[], opts: {
    path?: string; json?: boolean; yes?: boolean; codeOnly?: boolean;
    docs?: string[]; vault?: string; fromHook?: boolean;
  }) => {
    const query = queryParts.join(' ');
    const rootPath = path.resolve(opts.path ?? process.cwd());

    ensureIndexed(rootPath, {
      interactive: process.stdin.isTTY && process.stdout.isTTY,
      fromHook: opts.fromHook ?? false,
      originalQuery: query,
      flags: { yes: opts.yes, docs: opts.docs, vault: opts.vault, json: opts.json },
    });

    const dbPath = resolveDbPath(rootPath);

    const storage = new Storage(dbPath);
    if (opts.codeOnly) {
      const result = lookupCode(storage, query);
      const locations = result.nodes.map(({ name, file, line }) => ({ name, file, line }));
      const pathFallback = result.pathFallback;
      if (opts.json) {
        process.stdout.write(JSON.stringify({ query, nodes: locations, pathFallback }) + '\n');
      } else if (locations.length) {
        process.stdout.write(locations.map(({ name, file, line }) => `${file}:${line} ${name}`).join('\n') + '\n');
      } else {
        process.stdout.write(`No code matches for '${query}'. Try rg to search the source.\n`);
      }
      storage.close();
      return;
    }

    let nodes = storage.search(query);

    // Log query and update frequency-based score boosts (only for symbol hits)
    const matchedIds = nodes.filter(n => n.id !== undefined).map(n => n.id as number);
    storage.logQuery(query, matchedIds);
    storage.updateNodeScores(matchedIds);

    // Path fallback: if no symbols matched, try file-path substring match
    let pathFallback = false;
    if (nodes.length === 0) {
      nodes = storage.searchByPath(query);
      pathFallback = nodes.length > 0;
    }

    const ctx = new ContextExpander(storage);
    const flows = storage.getAllFlows();
    const warnings = storage.getWarnings();
    const notes = storage.searchNotes(query);
    const ts = Date.now();

    if (opts.json) {
      const json = buildQueryJSON({ query, nodes, timestamp: ts }, ctx, flows, warnings, notes, pathFallback);
      process.stdout.write(JSON.stringify(json, null, 2) + '\n');
    } else {
      const result = ctx.formatFull({ query, nodes, timestamp: ts }, flows, warnings, notes, pathFallback);
      process.stdout.write(result + '\n');
    }

    storage.close();
  });

// ─── flow ─────────────────────────────────────────────────────────────────────
program
  .command('flow <name>')
  .description('Trace execution flow from an entry point')
  .option('-p, --path <path>', 'project root path (defaults to cwd)')
  .option('--json', 'output structured JSON')
  .option('--yes', 'accept all defaults without prompting')
  .option('--docs <path>', 'add a doc source (repeatable)', collect, [])
  .option('--vault <path>', 'add an external vault path')
  .addOption(new Option('--from-hook', 'called from SessionStart hook (internal use)').hideHelp())
  .action((name: string, opts: {
    path?: string; json?: boolean; yes?: boolean;
    docs?: string[]; vault?: string; fromHook?: boolean;
  }) => {
    const rootPath = path.resolve(opts.path ?? process.cwd());

    ensureIndexed(rootPath, {
      interactive: process.stdin.isTTY && process.stdout.isTTY,
      fromHook: opts.fromHook ?? false,
      originalQuery: undefined,
      flags: { yes: opts.yes, docs: opts.docs, vault: opts.vault, json: opts.json },
    });

    const dbPath = resolveDbPath(rootPath);
    const storage = new Storage(dbPath);
    const detector = new FlowDetector(storage);
    const result = detector.detect(name);
    storage.upsertFlow({ name, steps: result.steps });

    if (opts.json) {
      process.stdout.write(
        JSON.stringify({
          name: result.name,
          steps: result.steps,
          cycleDetected: result.cycleDetected,
          truncated: result.truncated,
          timestamp: Date.now(),
        }, null, 2) + '\n'
      );
    } else {
      const ts = Date.now();
      const lines = [`NCA|flow:${name}|t:${ts}`, '[F]', detector.formatFlow(result)];
      process.stdout.write(lines.join('\n') + '\n');
    }

    storage.close();
  });

// ─── evolve ───────────────────────────────────────────────────────────────────
program
  .command('evolve')
  .description('Run architectural analysis and emit warnings')
  .option('-p, --path <path>', 'project root path (defaults to cwd)')
  .option('--json', 'output structured JSON')
  .option('--yes', 'accept all defaults without prompting')
  .option('--docs <path>', 'add a doc source (repeatable)', collect, [])
  .option('--vault <path>', 'add an external vault path')
  .addOption(new Option('--from-hook', 'called from SessionStart hook (internal use)').hideHelp())
  .action((opts: {
    path?: string; json?: boolean; yes?: boolean;
    docs?: string[]; vault?: string; fromHook?: boolean;
  }) => {
    const rootPath = path.resolve(opts.path ?? process.cwd());

    ensureIndexed(rootPath, {
      interactive: process.stdin.isTTY && process.stdout.isTTY,
      fromHook: opts.fromHook ?? false,
      originalQuery: undefined,
      flags: { yes: opts.yes, docs: opts.docs, vault: opts.vault, json: opts.json },
    });

    const dbPath = resolveDbPath(rootPath);
    const storage = new Storage(dbPath);
    const evolver = new Evolver(storage);
    const result = evolver.analyze(rootPath);

    if (opts.json) {
      process.stdout.write(
        JSON.stringify({ timestamp: Date.now(), warnings: result.warnings }, null, 2) + '\n'
      );
    } else {
      const RULE_NAMES: Record<string, string> = {
        R001: 'High complexity',
        R002: 'Long dependency chain',
        R003: 'Missing return type',
        R004: 'Circular dependency',
        R005: 'Deep call chain',
        R006: 'Isolated node',
      };
      const evolveTag = `NCA|evolve|t:${Date.now()}`;
      const evolveLines: string[] = [
        formatStatus(evolveTag),
        separator(),
        '  ' + header('ANALYSIS WARNINGS [W]'),
        separator(),
      ];
      if (result.warnings.length === 0) {
        evolveLines.push('');
        evolveLines.push('  ' + colors.green + '(no warnings)' + colors.reset);
      } else {
        const groups = new Map<string, typeof result.warnings>();
        for (const w of result.warnings) {
          const group = groups.get(w.rule_id) ?? [];
          group.push(w);
          groups.set(w.rule_id, group);
        }
        for (const [ruleId, ws] of groups) {
          const name = RULE_NAMES[ruleId] ?? ruleId;
          evolveLines.push('');
          evolveLines.push('  ' + header(`${name} (${ruleId}):`));
          for (const w of ws) {
            evolveLines.push(`    • ${w.node_id} — ${w.detail}`);
          }
        }
      }
      evolveLines.push('');
      evolveLines.push(separator());
      process.stdout.write(evolveLines.join('\n') + '\n');
    }

    storage.close();
  });

// ─── status ───────────────────────────────────────────────────────────────────
program
  .command('status')
  .description('Show NCA index status')
  .option('-p, --path <path>', 'project root path (defaults to cwd)')
  .option('--json', 'output structured JSON')
  .action((opts: { path?: string; json?: boolean }) => {
    const rootPath = path.resolve(opts.path ?? process.cwd());
    const dbPath = resolveDbPath(rootPath);

    if (!fs.existsSync(dbPath)) {
      const payload = { indexed: false, dbPath };
      process.stdout.write(
        opts.json ? JSON.stringify(payload) + '\n' : `NCA|status|no_index|db:${dbPath}\n`
      );
      process.exit(0);
    }

    const storage = new Storage(dbPath);
    const stats = storage.stats();
    const unindexedFiles = storage.getUnindexedFiles();
    const ts = Date.now();

    // Known reasons always appear in the breakdown, even at 0, so the
    // grouping stays legible as new reasons show up over time; any reason
    // not in this list (future additions) is appended after, sorted.
    const KNOWN_UNINDEXED_REASONS = ['parser_error', 'over_size_limit'];
    const unindexedByReason: Record<string, number> = {};
    for (const r of KNOWN_UNINDEXED_REASONS) unindexedByReason[r] = 0;
    for (const f of unindexedFiles) {
      unindexedByReason[f.reason] = (unindexedByReason[f.reason] ?? 0) + 1;
    }
    const reasonOrder = [
      ...KNOWN_UNINDEXED_REASONS,
      ...Object.keys(unindexedByReason).filter(r => !KNOWN_UNINDEXED_REASONS.includes(r)).sort(),
    ];

    if (opts.json) {
      process.stdout.write(
        JSON.stringify({
          timestamp: ts,
          files: stats.files,
          nodes: stats.nodes,
          flows: stats.flows,
          warnings: stats.warnings,
          dbPath,
          dbSize: stats.dbSize,
          unindexed: unindexedFiles,
          unindexedByReason,
        }, null, 2) + '\n'
      );
    } else {
      const sizeKb = (stats.dbSize / 1024).toFixed(0);
      const unindexedSummary = stats.unindexed > 0
        ? `${stats.unindexed} (${reasonOrder.map(r => `${r} ${unindexedByReason[r]}`).join(', ')})`
        : String(stats.unindexed);
      const statusLines = [
        formatStatus(`NCA|status|t:${ts}`),
        separator(),
        '  ' + header('NCA STATUS'),
        separator(),
        '  ' + formatField('nodes', stats.nodes),
        '  ' + formatField('files', stats.files),
        '  ' + formatField('flows', stats.flows),
        '  ' + formatField('warnings', stats.warnings),
        '  ' + formatField('unindexed', unindexedSummary),
        '  ' + formatField('db', dbPath),
        '  ' + formatField('size', `${sizeKb} KB`),
      ];
      if (unindexedFiles.length > 0) {
        statusLines.push(separator());
        statusLines.push('  ' + header('UNINDEXED FILES'));
        for (const f of unindexedFiles) {
          statusLines.push(`  ${f.path} (${f.reason})`);
        }
      }
      statusLines.push(separator());
      process.stdout.write(statusLines.join('\n') + '\n');
    }

    storage.close();
  });

// ─── watch ────────────────────────────────────────────────────────────────────
program
  .command('watch [path]')
  .description('Watch for file changes and auto-reindex (requires chokidar)')
  .option('-v, --verbose', 'log each reindex event')
  .option('--code-only', 'watch code without indexing Markdown or generating a skill')
  .action(async (watchPath: string | undefined, opts: { verbose?: boolean; codeOnly?: boolean }) => {
    const rootPath = path.resolve(watchPath ?? process.cwd());

    if (!fs.existsSync(rootPath)) {
      process.stderr.write(`Error: path not found: ${rootPath}\n`);
      process.exit(1);
    }

    let chokidar: any;
    try {
      chokidar = require('chokidar');
    } catch {
      process.stderr.write(
        'Error: chokidar not installed. Run: npm install chokidar\n'
      );
      process.exit(1);
    }

    const dbPath = resolveDbPath(rootPath);
    const storage = new Storage(dbPath);
    const scanner = new Scanner(storage);
    const vaultScanner = opts.codeOnly
      ? undefined
      : new (require('./vault/scanner.js') as typeof import('./vault/scanner.js')).VaultScanner(storage.db, storage);

    // Initial scan
    scanner.scan(rootPath, { verifyContent: opts.codeOnly });
    await vaultScanner?.scan(rootPath, { excludedDirNames: PROJECT_MD_EXCLUDED_DIRS, quiet: true });
    new Linker(storage).link(rootPath);
    new FlowDetector(storage).detectAll();
    const initStats = storage.stats();
    process.stdout.write(
      `NCA|watch_ready|root:${rootPath}|nodes:${initStats.nodes}|notes:${initStats.notes}\n`
    );

    const DEBOUNCE_MS = 300;
    let debounceTimer: ReturnType<typeof setTimeout> | null = null;
    const pendingChanges = new Set<string>();
    const pendingDeletes = new Set<string>();

    async function flush(): Promise<void> {
      const changed = [...pendingChanges];
      const deleted = [...pendingDeletes];
      pendingChanges.clear();
      pendingDeletes.clear();

      const changedMd = changed.filter(fp => fp.endsWith('.md'));
      const changedCode = changed.filter(fp => !fp.endsWith('.md'));
      const deletedMd = deleted.filter(fp => fp.endsWith('.md'));
      const deletedCode = deleted.filter(fp => !fp.endsWith('.md'));

      // Handle code deletions
      for (const fp of deletedCode) {
        storage.deleteNodesForFile(fp);
        storage.deleteFileRecord(fp);
        if (opts.verbose) process.stdout.write(`NCA|watch_unlink|${fp}\n`);
      }

      // Handle markdown deletions
      for (const fp of deletedMd) {
        vaultScanner?.deleteMdFile(fp);
        if (opts.verbose) process.stdout.write(`NCA|watch_unlink_md|${fp}\n`);
      }

      // Re-index code files
      let totalParsed = 0;
      let totalMs = 0;
      for (const fp of changedCode) {
        const r = scanner.scanFile(fp, rootPath, { verifyContent: opts.codeOnly });
        totalParsed += r.parsed;
        totalMs += r.durationMs;
        if (opts.verbose) process.stdout.write(`NCA|watch_reindex_file|${fp}|parsed:${r.parsed}|ms:${r.durationMs}\n`);
      }

      // Re-index markdown files
      for (const fp of changedMd) {
        const outcome = await vaultScanner?.scanMdFile(fp);
        if (opts.verbose) process.stdout.write(`NCA|watch_reindex_md|${fp}|${outcome}\n`);
      }

      // Relink and redetect whenever anything changed
      if (deleted.length > 0 || changed.length > 0) {
        new Linker(storage).link(rootPath);
        new FlowDetector(storage).detectAll();
        const stats = storage.stats();
        process.stdout.write(
          `NCA|watch_reindex|files:${totalParsed}|nodes:${stats.nodes}|notes:${stats.notes}|ms:${totalMs}\n`
        );
        if (vaultScanner) {
          const skillContent = generateSkill(dbPath);
          const skillPath = path.join(path.dirname(dbPath), 'SKILL.md');
          fs.writeFileSync(skillPath, skillContent, 'utf-8');
        }
      }
    }

    function schedule(fp: string, type: 'change' | 'unlink'): void {
      if (type === 'unlink') pendingDeletes.add(fp);
      else pendingChanges.add(fp);
      if (debounceTimer) clearTimeout(debounceTimer);
      debounceTimer = setTimeout(flush, DEBOUNCE_MS);
    }

    const ignored = [
      /(^|[/\\])\../, // dot files/dirs
      ...(opts.codeOnly ? [/\.md$/] : []),
      /node_modules/,
      /[/\\]dist[/\\]/,
      /[/\\]build[/\\]/,
      /[/\\]\.nca[/\\]/,
      /[/\\]__pycache__[/\\]/,
    ];

    const watcher = chokidar.watch(rootPath, {
      ignored,
      persistent: true,
      ignoreInitial: true,
      awaitWriteFinish: { stabilityThreshold: 100, pollInterval: 50 },
    });

    watcher
      .on('add', (fp: string) => schedule(fp, 'change'))
      .on('change', (fp: string) => schedule(fp, 'change'))
      .on('unlink', (fp: string) => schedule(fp, 'unlink'))
      .on('error', (err: Error) => process.stderr.write(`NCA|watch_error|${err.message}\n`));

    process.stdout.write(`NCA|watching|${rootPath}\n`);

    process.on('SIGINT', () => {
      watcher.close();
      storage.close();
      process.exit(0);
    });
    process.on('SIGTERM', () => {
      watcher.close();
      storage.close();
      process.exit(0);
    });
  });

// ─── insights ─────────────────────────────────────────────────────────────────
program
  .command('insights')
  .description('Show most frequently queried nodes')
  .option('-p, --path <path>', 'project root path (defaults to cwd)')
  .option('--json', 'output structured JSON')
  .action((opts: { path?: string; json?: boolean }) => {
    const rootPath = path.resolve(opts.path ?? process.cwd());
    const dbPath = resolveDbPath(rootPath);

    if (!fs.existsSync(dbPath)) {
      const msg = `NCA|error|no_index|run: nca scan ${rootPath}`;
      process.stdout.write(opts.json ? JSON.stringify({ error: msg }) + '\n' : msg + '\n');
      process.exit(1);
    }

    const storage = new Storage(dbPath);
    const insights = storage.topInsights();

    if (opts.json) {
      process.stdout.write(
        JSON.stringify({ timestamp: Date.now(), insights }, null, 2) + '\n'
      );
    } else {
      const ts = Date.now();
      const lines = [`NCA|insights|t:${ts}`, '[HOT]'];
      for (const i of insights) {
        lines.push(`${i.name}|q:${i.query_count}|boost:${i.score_boost.toFixed(2)}|f:${i.file}`);
      }
      if (insights.length === 0) lines.push('(no data yet)');
      process.stdout.write(lines.join('\n') + '\n');
    }

    storage.close();
  });

// ─── migrate ──────────────────────────────────────────────────────────────────
program
  .command('migrate')
  .description('Manage schema migrations')
  .option('-p, --path <path>', 'project root path (defaults to cwd)')
  .option('--status', 'Show migration status without applying')
  .option('--apply', 'Force migration run (already runs at startup; use to migrate explicitly)')
  .action((opts: { path?: string; status?: boolean; apply?: boolean }) => {
    if (!opts.status && !opts.apply) {
      process.stderr.write(`NCA|error|migrate requires --status or --apply\n`);
      process.exit(1);
    }

    const rootPath = path.resolve(opts.path ?? process.cwd());
    const dbPath = resolveDbPath(rootPath);
    // Storage constructor already runs pending migrations.
    const storage = new Storage(dbPath);

    if (opts.status) {
      const status = storage.getMigrationStatus();
      const migrateTag = `NCA|migrate_status|current:${status.currentVersion}|target:${status.targetVersion}|pending:${status.pending.length}`;
      const migrateLines = [
        formatStatus(migrateTag),
        separator(),
        '  ' + header('MIGRATION STATUS'),
        separator(),
        '  ' + formatField('current', status.currentVersion),
        '  ' + formatField('target', status.targetVersion),
        '  ' + formatField('pending', status.pending.length),
        '',
      ];
      if (status.pending.length === 0) {
        migrateLines.push('  ' + colors.green + 'Database is up to date.' + colors.reset);
      } else {
        migrateLines.push('  ' + colors.yellow + 'Pending migrations:' + colors.reset);
        for (const p of status.pending) {
          migrateLines.push(`    • v${p.version} — ${p.name}`);
        }
      }
      migrateLines.push(separator());
      process.stdout.write(migrateLines.join('\n') + '\n');
    } else if (opts.apply) {
      process.stdout.write(`NCA|migrate_complete\n`);
    }

    storage.close();
  });

registerBriefCommands(program);

// ─── impact ───────────────────────────────────────────────────────────────────

program
  .command('impact [diff-spec]')
  .description('Analyse impact of a diff: callers, docs, security, silent-fallback per symbol')
  .option('--path <path>', 'project root (default: cwd)')
  .option('--json', 'output as JSON')
  .option('--air', 'output AIR record JSON')
  .option('--out <file>', 'write report to file instead of stdout')
  .action((diffSpec: string | undefined, opts: { path?: string; json?: boolean; air?: boolean; out?: string }) => {
    const {
      ImpactAnalyzer,
      formatText,
      formatJSON,
      formatAIR,
    } = require('./impact.js') as typeof import('./impact.js');

    const repoRoot = opts.path ? path.resolve(opts.path) : process.cwd();
    const dbPath = resolveDbPath(repoRoot);
    const storage = new Storage(dbPath);

    const analyzer = new ImpactAnalyzer(storage, repoRoot);
    const spec = diffSpec ?? '';

    const diffText = analyzer.getDiffText(spec, repoRoot);
    const parsed = analyzer.parseGitDiff(diffText);
    const report = analyzer.analyze(parsed, diffText);
    const taskLabel = analyzer.getTaskLabel(spec, repoRoot);

    storage.close();

    let output: string;
    if (opts.air) {
      output = formatAIR(report, taskLabel);
    } else if (opts.json) {
      output = formatJSON(report);
    } else {
      output = formatText(report, spec);
    }

    if (opts.out) {
      fs.writeFileSync(path.resolve(opts.out), output, 'utf-8');
      process.stdout.write(`Written to ${opts.out}\n`);
    } else {
      process.stdout.write(output + '\n');
    }
  });

registerTraceCommands(program.command('corpus').description('Agent session analysis (Atlas Trace)'));

program.parse(process.argv);
