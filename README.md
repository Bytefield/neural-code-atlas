# Neural Code Atlas and Atlas tools

Neural Code Atlas is the local structural code index, built with Tree-sitter and
SQLite and available through the CLI and MCP. Atlas Brief assembles task context.
Atlas Trace analyzes recorded coding-agent sessions. All three are maintained in
this repository.

## Code navigation with NCA

```bash
nca scan . --code-only
nca ask handleRequest --code-only
nca watch . --code-only
```

Code-only scanning skips Markdown indexing and generated skill updates. Code-only
lookup returns matching source locations with one-based lines, without graph
expansion or usage tracking. Verify matches against the source and use `rg` for
misses and skipped files.

The shared code API in `src/code-index.ts` owns CLI incremental refresh and
compact lookup. Each worktree has its own index. Refresh failures roll back
partial index writes.

For Codex, start `nca mcp --fresh-code`. Its `find_code` tool accepts the
absolute current worktree root and a symbol, path fragment or literal text query.
The tool searches current source with `rg` before consulting structural data.
It verifies at most five candidate files, using content hashes even when
timestamps match, and persists updates in `.nca/codex.db` only for returned files.
A candidate discarded for response size may have been verified or parsed.
Unchanged content reuses its parsed
structure. There is no full-worktree refresh or global dependency relink for a
lookup. `rg` must be available on PATH in the MCP server's environment.

Results contain relative source paths and bounded excerpts from current source,
including plain configuration values. File-path queries can find source without
symbols. Changed, new, renamed and deleted files are discovered through the live
search rather than a stale global symbol inventory. Selective updates do not
attest completeness of the worktree index or dependency graph.

Fresh lookup results preserve `nodes[].name`, `file` and one-based `line`, and
add match provenance, excerpt spans, refresh counters, scope and truncation metadata. The
response has fixed match, excerpt and serialized-size limits. An empty result
describes that search scope; it does not establish absence from the entire
repository. Inspect further source or use `rg` for unsupported files, incomplete
results and complete caller searches. Existing
`.nca/nca.db` data remains available through the legacy commands.

For a separate remote-main snapshot, run `bash .git-hooks/sync-main-index` with
the remote URL and a dedicated cache directory. It publishes `current` after
successfully indexing a changed commit. Schedule the script locally to follow
remote merges. The indexed revision is in `current/.nca/revision`.

## Atlas Brief

```bash
atlas-brief task "Review booking availability"
atlas-brief brief --light --json
```

Brief's command registration is shared with `nca task` and `nca brief`.
Its compiler gets code symbols through NCA's API and document data through its
own adapter. Task files, note tables and document-to-code links retain their
existing locations. Legacy Brief JSON retains zero-based lines for compatibility.

Brief also exposes `atlas-brief vault scan/search/get`, `atlas-brief related`
and `atlas-brief docs audit`. They share registration with the corresponding
`nca vault`, `nca related` and `nca docs audit` commands. Document storage
migration remains a separate decision.

## Atlas Trace

```bash
atlas-trace extract --project myapp --project-root /path/to/myapp --phase baseline
atlas-trace orientation --project myapp --phase baseline
atlas-trace insights --project myapp
```

Trace shares command registration with `nca corpus` and works independently
of the code index. The default source is Claude. Use `--source codex` to extract
timestamped rollout records from Codex's sessions directory:

```bash
atlas-trace extract --source codex --input /path/to/rollout.jsonl --project myapp --project-root /path/to/myapp --phase baseline
atlas-trace orientation --source codex --project myapp --phase baseline --json
atlas-trace insights --source codex --project myapp
```

Codex events and reports live under `~/.nca/metrics/<project>/codex/`.
Claude output paths and schemas are preserved, including opt-in nested subagent
extraction with `--include-subagents` and orientation_event_v4. That flag
currently applies to the Claude source.

Codex ingestion keeps recorded timestamps, session identities, prompt hashes and
tool metadata. Native completed operations take precedence over their wrapper
calls. Failed or unknown writes do not establish a completed edit. Input coverage
counts identify unreadable, unrecognized and malformed records. Bare
`codex exec --json` streams require their associated rollout for timestamps
and cwd metadata.

Metrics describe activity in the recorded session cwd. A tool can target files
outside that cwd, so repository-level edit attribution requires separate file
evidence. Codex's recommendation thresholds await cross-client calibration.

The insights engine has been validated against one real corpus of 93 sessions,
where it reproduced three previously derived decisions. Cross-user and
cross-codebase validation is pending. Recommendations retain their evidence,
rule thresholds and categorical confidence in the output.

## AIR impact export

`nca impact --air` owns the AIR v0.0.1 export of a code-impact report. Its task
label comes from Git or the local-change label, and its timestamp records report
generation. The exporter emits empty session references and unknown approval
fields. A human-reviewed record can attach independent approval evidence.

Atlas Trace analyzes recorded session events. AIR can be cited as complementary
impact evidence in a review. Its export and versioned CLI contract remain with
NCA's impact reporting; importing AIR into Trace is future work.

## Install

```bash
npm i -g @synio-es/neural-code-atlas
nca --help
```

Native modules (`better-sqlite3`, `tree-sitter`) need build tools; see `INSTALL.md`.

## Commands

**Corpus** — `nca corpus extract` (`--project`, `--project-root`, `--phase baseline|treatment`,
`--since`, `--until`, `--dry-run`, `--include-worktrees`, `--min-events`) ·
`nca corpus orientation` (`--project`, `--phase`, `--json`, `--csv`, `--include-no-write`) ·
`nca corpus insights` (`--project`).

**Code** — `nca ask <query…>` · `nca flow <name>` · `nca impact [diff-spec]` (`--json`, `--air`,
`--out`) · `nca evolve`.

**Docs & vault** — `nca vault scan <path>` · `nca vault search <query>` · `nca vault get <id|path>` ·
`nca related <symbol|doc>` · `nca docs audit`.

**Context** — `nca task [description]` (`--show`, `--clear`) · `nca brief [--light]`.

**Index** — `nca scan [path]` · `nca status` · `nca watch [path]` · `nca insights` ·
`nca projects` · `nca migrate`.

**Server** — `nca mcp`.

`nca <command> --help` for full options.

## MCP server (Claude Code)

```json
{ "mcpServers": { "nca": { "command": "nca", "args": ["mcp"] } } }
```

Tools: `nca_ask`, `nca_flow`, `nca_status`, `nca_evolve`, `nca_insights`, `nca_projects`.
The project is autodetected from the working directory; pass `project` to target another.

The MCP server is a long-lived process. After rebuilding or upgrading NCA, restart the
connection — a stale server against a migrated database reports
`NCA schema version mismatch: db_version=… build_version=… db_path=…` with the fix.

## Graph analytics

Computed on every scan, stored in the index, surfaced in `nca ask` and `SKILL.md`:
**Louvain communities** (which files form natural modules), **PageRank** (load-bearing
nodes), **betweenness** (bottlenecks everything routes through), **god nodes** (coupling
above the p95 of the graph).

`SKILL.md` — written to `.nca/` on every scan — is a token-efficient map: modules with node
counts, top nodes by PageRank, god nodes, cycle and deep-chain counts, indexed docs. Safe to
commit; it contains only structural metadata.

## Configuration

`.nca/config.json` in the project root:

```json
{
  "exclude": ["generated", "vendor"],
  "include_extensions": [".ts", ".js", ".py"],
  "max_file_size_kb": 256,
  "evolve": { "complexityThreshold": 10, "maxParamsThreshold": 7, "maxDepsThreshold": 15, "maxChainDepth": 6 }
}
```

Languages: TypeScript (`.ts`, `.tsx`), JavaScript (`.js`, `.jsx`, `.mjs`, `.cjs`), Python.

## Keeping the index current

`nca scan` is deliberate, not automatic. First time on a repo, after large refactors or
import changes, or when `nca status` shows an old scan: rescan. Small edits: not needed.
Long sessions: `nca watch`. Optional post-commit hook in `.git-hooks/`.

After upgrading NCA, just run `nca scan`: if the parser changed, the index performs a
one-time full reparse on its own and then returns to incremental. No wipe needed.

## Privacy

`nca corpus extract` runs on your machine and writes derived events only. The file it
produces contains paths, tool names, timestamps, session ids, counts and, for `nca_ask` calls,
a result label (`hit` / `clean_no_match` / `noisy_fallback` / `error`) computed at extraction.
The raw transcript text is read once and never persisted. Open the output and read it before
sharing it with anyone.

Claude Code deletes transcripts after ~30 days by default. Derived evidence that cannot be
recomputed after that is extracted first and kept as the canonical record.

## Known limitations

- `nca_ask` is exact-name only; its earlier description over-promised ("function name,
  concept, module…"). Recorded, not yet changed.
- Files the parser cannot index, or that exceed `max_file_size_kb`, are excluded from the
  index — and listed by `nca status` with the reason, so the blind spot is visible.
- The insights engine has been validated on one corpus. Cross-user validation is pending.
- One test (`VAULT-04`) fails on native Windows only (path separator). Windows is a
  first-class target; this is tracked debt.

## Changelog

See [CHANGELOG.md](CHANGELOG.md). Highlights:

- **1.6.2** — parsing over 32 KB, visible `unindexed` files with reasons, self-upgrading
  index on parser changes.
- **1.6.0** — `nca corpus insights`, `orientation_event_v3`, `nca impact`, `.tsx` grammar fix,
  clean `nca_ask` no-match, structured schema-skew error, frozen replay fixture.
- **1.5.0** — vault search/get, `nca related`, `nca docs audit`, `nca task` / `nca brief`.
- **1.3.0** — unified code + docs indexing.
- **1.2.0** — graph analytics, `SKILL.md`.

## License

MIT
