# Working on NCA and Atlas

Read the current README for product boundaries and entry points. Check the working tree before changing shared code and preserve changes owned by other work.

- NCA owns structural code indexing, dependency navigation and code coverage. Code-only CLI lookup and fresh MCP use the shared code API.
- Atlas Brief owns task context and document commands. Its adapters preserve existing task files, note tables and document-to-code links.
- Atlas Trace owns source-specific session ingestion and derived metrics. Preserve existing Claude event formats and output paths when adding another source.
- AIR v0.0.1 is the impact-report export from `nca impact --air`. Its generated metadata and approval placeholders need separate evidence when interpreting intent or approval.

Build with `npm run build` and test with `npm test`. Run native dependencies in the environment where they were built. The current local installation uses Linux native modules through WSL. Coordinate builds because all entry points share `dist/`.

For a reproducible defect, verify the failing behavior and use a regression that fails before the correction when feasible. Preserve the previous command and data contracts unless the user requests changing them. Add database migrations instead of rewriting previously applied migrations.

Session ingestion persists metadata and derived hashes. Keep raw prompts, source text, command output and tool arguments out of derived event files. Derive event identity, timestamps and status from recorded evidence and report unsupported input explicitly.
