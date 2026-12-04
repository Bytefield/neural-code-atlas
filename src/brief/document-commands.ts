import { Option, type Command } from 'commander';
import * as fs from 'fs';
import * as path from 'path';
import { collect, ensureIndexed } from '../cli-setup.js';
import { colors, formatField, header, separator } from '../format.js';
import { resolveDbPath, Storage } from '../storage.js';

export function registerBriefDocumentCommands(program: Command): void {
  const vault = program.command('vault').description('Vault Obsidian operations');

  vault
    .command('scan <root>')
    .description('Index a Markdown vault into NCA')
    .option('--dry-run', 'do not write to DB')
    .option('--verbose', 'verbose output')
    .action(async (root: string, opts: { dryRun?: boolean; verbose?: boolean }) => {
      const rootPath = path.resolve(root);

      if (!fs.existsSync(rootPath)) {
        process.stderr.write(`Error: path not found: ${rootPath}\n`);
        process.exit(1);
      }

      const { VaultScanner } = require('../vault/scanner.js') as typeof import('../vault/scanner.js');
      const dbPath = resolveDbPath(rootPath);
      const storage = new Storage(dbPath);
      const db = storage.db;
      const scanner = new VaultScanner(db, storage);

      await scanner.scan(rootPath, { dryRun: opts.dryRun, verbose: opts.verbose });

      storage.close();
    });

  vault
    .command('search <query>')
    .description('Search vault notes via full-text search')
    .option('--root <path>', 'vault root path (must match the path used in vault scan)')
    .option('--area <area>', 'filter by area')
    .option('--type <type>', 'filter by note type')
    .option('--status <status>', 'filter by status (vigente|borrador|obsoleto)')
    .option('--limit <n>', 'max results (default 10, max 50)', '10')
    .option('--json', 'output as JSON')
    .option('--yes', 'accept all defaults without prompting')
    .option('--docs <path>', 'add a doc source (repeatable)', collect, [])
    .option('--vault <path>', 'add an external vault path')
    .addOption(new Option('--from-hook', 'called from SessionStart hook (internal use)').hideHelp())
    .action((query: string, opts: {
      root?: string; area?: string; type?: string; status?: string;
      limit: string; json?: boolean; yes?: boolean;
      docs?: string[]; vault?: string; fromHook?: boolean;
    }) => {
      const repoRoot = process.cwd();
      ensureIndexed(repoRoot, {
        interactive: process.stdin.isTTY && process.stdout.isTTY,
        fromHook: opts.fromHook ?? false,
        originalQuery: query,
        flags: { yes: opts.yes, docs: opts.docs, vault: opts.vault, json: opts.json },
      });

      const dbPath = opts.root ? resolveDbPath(path.resolve(opts.root)) : resolveDbPath();
      const storage = new Storage(dbPath);

      const limit = Math.min(Math.max(1, parseInt(opts.limit, 10) || 10), 50);
      const filters = {
        ...(opts.area ? { area: opts.area } : {}),
        ...(opts.type ? { type: opts.type } : {}),
        ...(opts.status ? { status: opts.status } : {}),
      };

      const results = storage.vaultSearch(query, filters, limit);
      storage.close();

      if (opts.json) {
        process.stdout.write(JSON.stringify(results, null, 2) + '\n');
        return;
      }

      if (results.length === 0) {
        process.stdout.write('No results found.\n');
        return;
      }

      const lines: string[] = [separator()];
      for (const r of results) {
        const area = r.area ?? '—';
        const type = r.type ?? '—';
        const updated = r.updated ?? '—';
        const summary = r.summary ? (r.summary.length > 60 ? r.summary.slice(0, 57) + '...' : r.summary) : '—';
        lines.push(`${colors.bold}${r.id}${colors.reset} | ${area} | ${type} | ${updated} | ${summary}`);
        lines.push(`  ${colors.gray}${r.path}${colors.reset}`);
        if (r.snippet) lines.push(`  ${colors.gray}${r.snippet}${colors.reset}`);
        lines.push(separator());
      }
      process.stdout.write(lines.join('\n') + '\n');
    });

  vault
    .command('get <id_or_path>')
    .description('Retrieve a vault note by id or path')
    .option('--root <path>', 'vault root path (must match the path used in vault scan)')
    .option('--body', 'include full markdown body')
    .option('--json', 'output as JSON')
    .option('--yes', 'accept all defaults without prompting')
    .option('--docs <path>', 'add a doc source (repeatable)', collect, [])
    .option('--vault <path>', 'add an external vault path')
    .addOption(new Option('--from-hook', 'called from SessionStart hook (internal use)').hideHelp())
    .action((idOrPath: string, opts: {
      root?: string; body?: boolean; json?: boolean; yes?: boolean;
      docs?: string[]; vault?: string; fromHook?: boolean;
    }) => {
      const repoRoot = process.cwd();
      ensureIndexed(repoRoot, {
        interactive: process.stdin.isTTY && process.stdout.isTTY,
        fromHook: opts.fromHook ?? false,
        originalQuery: undefined,
        flags: { yes: opts.yes, docs: opts.docs, vault: opts.vault, json: opts.json },
      });

      const dbPath = opts.root ? resolveDbPath(path.resolve(opts.root)) : resolveDbPath();
      const storage = new Storage(dbPath);

      const note = storage.vaultGet(idOrPath, opts.body);
      storage.close();

      if (!note) {
        process.stderr.write(`Error: note not found: ${idOrPath}\n`);
        process.exit(1);
      }

      if (opts.json) {
        process.stdout.write(JSON.stringify(note, null, 2) + '\n');
        return;
      }

      const lines: string[] = [
        separator(),
        header(note.id),
        '',
        formatField('path',       note.path),
        formatField('status',     note.status),
        formatField('area',       note.area ?? '—'),
        formatField('type',       note.type ?? '—'),
        formatField('updated',    note.updated ?? '—'),
        formatField('indexed_at', note.indexed_at),
      ];
      if (note.summary) lines.push(formatField('summary', note.summary));
      lines.push(separator());
      if (opts.body && note.body !== undefined) {
        lines.push('');
        lines.push(note.body);
      }
      process.stdout.write(lines.join('\n') + '\n');
    });

  // ─── related ──────────────────────────────────────────────────────────────────

  program
    .command('related <symbol_or_doc>')
    .description('Show docs referencing a symbol, or symbols referenced by a doc')
    .option('--root <path>', 'vault/project root to use for DB resolution')
    .option('--json', 'output as JSON')
    .action((symbolOrDoc: string, opts: { root?: string; json?: boolean }) => {
      const dbPath = opts.root ? resolveDbPath(path.resolve(opts.root)) : resolveDbPath();
      const storage = new Storage(dbPath);

      // Resolution strategy:
      // 1. If arg contains '/' or ends with '.md' → definitely a doc path/id
      // 2. Otherwise: try vaultGet — if a note with that id/stem exists, treat as doc; else as symbol
      const looksLikeDoc = symbolOrDoc.includes('/') || symbolOrDoc.endsWith('.md');
      const noteCandidate = storage.vaultGet(symbolOrDoc);
      const isDoc = looksLikeDoc || noteCandidate !== null;

      if (isDoc) {
        // Resolve to note_id: use the looked-up note id or fall back to the raw arg
        const noteId = noteCandidate?.id ?? symbolOrDoc;
        const symbols = storage.getSymbolsByDoc(noteId);
        storage.close();

        if (opts.json) {
          process.stdout.write(JSON.stringify({ doc: symbolOrDoc, symbols }, null, 2) + '\n');
          return;
        }

        const linked = symbols.filter(s => s.nodeId !== null).length;
        process.stdout.write(`Symbols referenced by '${symbolOrDoc}':\n`);
        if (symbols.length === 0) {
          process.stdout.write('  (none)\n');
        } else {
          for (const s of symbols) {
            const status = s.nodeId ? '[linked]' : '[unlinked]';
            process.stdout.write(`  ${s.symbol} ${status}\n`);
          }
        }
        process.stdout.write(`(${symbols.length} symbols, ${linked} linked to code graph)\n`);
      } else {
        // Treat as symbol name
        const docs = storage.getDocsBySymbol(symbolOrDoc);
        storage.close();

        if (opts.json) {
          process.stdout.write(JSON.stringify({ symbol: symbolOrDoc, docs }, null, 2) + '\n');
          return;
        }

        process.stdout.write(`Docs referencing '${symbolOrDoc}':\n`);
        if (docs.length === 0) {
          process.stdout.write('  (none)\n');
        } else {
          for (const d of docs) {
            const summary = d.excerpt ? ` — ${d.excerpt}` : '';
            process.stdout.write(`  ${d.file}${summary}\n`);
          }
        }
        process.stdout.write(`(${docs.length} docs found)\n`);
      }
    });

  // ─── docs ─────────────────────────────────────────────────────────────────────

  const docs = program.command('docs').description('Documentation coverage operations');

  docs
    .command('audit')
    .description('Audit documentation coverage of the code graph (read-only)')
    .option('--root <path>', 'project root to use for DB resolution')
    .option('--json', 'output as JSON')
    .action((opts: { root?: string; json?: boolean }) => {
      const dbPath = opts.root ? resolveDbPath(path.resolve(opts.root)) : resolveDbPath();
      const storage = new Storage(dbPath);
      const db = storage.db;

      // 1. All nodes in graph
      const allNodes = storage.getAllNodes();
      const totalSymbols = allNodes.length;

      // 2. Which nodes have at least one doc_code_edge with non-null node_id?
      // node_id in doc_code_edges is stored as "file:name" composite
      const documentedNodeIds = new Set<string>(
        (db.prepare(`SELECT DISTINCT node_id FROM doc_code_edges WHERE node_id IS NOT NULL`).all() as { node_id: string }[])
          .map(r => r.node_id)
      );

      const documentedCount = allNodes.filter(n => documentedNodeIds.has(`${n.file}:${n.name}`)).length;
      const undocumentedNodes = allNodes.filter(n => !documentedNodeIds.has(`${n.file}:${n.name}`));

      // 3. Top undocumented by PageRank
      // Compute pagerank on the live graph
      const { GraphSnapshot } = require('../graph.js') as typeof import('../graph.js');
      const { pagerank } = require('../graph/pagerank.js') as typeof import('../graph/pagerank.js');
      const snap = GraphSnapshot.build(storage);
      const ranks = pagerank(snap);

      // Sort undocumented by pagerank descending
      const undocWithRank = undocumentedNodes
        .map(n => ({ node: n, rank: ranks.get(`${n.file}:${n.name}`) ?? 0 }))
        .sort((a, b) => b.rank - a.rank)
        .slice(0, 10);

      // 4. Orphaned docs: notes with references.symbols where ALL edges have node_id NULL
      const orphanedRows = db.prepare(`
        SELECT dce.note_id, n.path, COUNT(*) as total,
               SUM(CASE WHEN dce.node_id IS NULL THEN 1 ELSE 0 END) as broken
        FROM doc_code_edges dce
        JOIN notes n ON n.id = dce.note_id
        GROUP BY dce.note_id, n.path
        HAVING broken = total AND total > 0
      `).all() as { note_id: string; path: string; total: number; broken: number }[];

      // 5. Broken edges: edges where node_id IS NULL
      const brokenRows = db.prepare(`
        SELECT dce.symbol_name, COUNT(*) as doc_count
        FROM doc_code_edges dce
        WHERE dce.node_id IS NULL
        GROUP BY dce.symbol_name
        ORDER BY doc_count DESC
      `).all() as { symbol_name: string; doc_count: number }[];

      storage.close();

      const coveragePct = totalSymbols > 0
        ? Math.round((documentedCount / totalSymbols) * 100)
        : 0;

      if (opts.json) {
        const result = {
          totalSymbols,
          documentedCount,
          undocumentedCount: totalSymbols - documentedCount,
          coveragePct,
          topUndocumented: undocWithRank.map(({ node, rank }) => ({
            name: node.name,
            file: node.file,
            rank,
          })),
          orphanedDocs: orphanedRows.map(r => ({
            noteId: r.note_id,
            path: r.path,
            brokenRefs: r.broken,
          })),
          brokenEdges: brokenRows.map(r => ({
            symbol: r.symbol_name,
            docCount: r.doc_count,
          })),
        };
        process.stdout.write(JSON.stringify(result, null, 2) + '\n');
        return;
      }

      const lines: string[] = [
        'NCA Documentation Coverage',
        '─'.repeat(40),
        `Indexed symbols:     ${totalSymbols}`,
        `Documented:          ${documentedCount}  (${coveragePct}%)`,
        `Undocumented:        ${totalSymbols - documentedCount}  (${100 - coveragePct}%)`,
      ];

      if (undocWithRank.length > 0) {
        lines.push('');
        lines.push('Top undocumented symbols (by centrality):');
        for (const { node } of undocWithRank) {
          const name = node.name.padEnd(30);
          lines.push(`  ${name} ${node.file}`);
        }
      }

      if (orphanedRows.length > 0) {
        lines.push('');
        lines.push('Orphaned docs (all referenced symbols unlinked):');
        for (const r of orphanedRows) {
          lines.push(`  ${r.path} — ${r.broken} broken reference${r.broken !== 1 ? 's' : ''}`);
        }
      }

      if (brokenRows.length > 0) {
        lines.push('');
        lines.push('Broken edges (symbol referenced in docs but not in graph):');
        for (const r of brokenRows) {
          lines.push(`  ${r.symbol_name} — referenced in ${r.doc_count} doc${r.doc_count !== 1 ? 's' : ''}, not in graph`);
        }
      }

      process.stdout.write(lines.join('\n') + '\n');
    });
}
