import * as fs from 'fs';
import { resolveDbPath } from './storage.js';

/** Collector for repeatable --docs options */
export function collect(val: string, prev: string[]): string[] {
  return prev.concat([val]);
}

export interface EnsureIndexedOptions {
  interactive: boolean;
  fromHook: boolean;
  originalQuery?: string;
  flags: {
    yes?: boolean;
    docs?: string[];
    vault?: string;
    json?: boolean;
  };
}

function runSetupWizard(repoRoot: string, originalQuery?: string): void {
  // TODO(context-compiler-phase3): interactive wizard for first-run setup
  void repoRoot; void originalQuery;
  console.error('NCA index not found. Run: nca scan .');
  process.exit(1);
}

function runSilentSetup(repoRoot: string, flags: EnsureIndexedOptions['flags']): void {
  // TODO(context-compiler-phase3): auto-detect sources and run setup from flags
  void repoRoot; void flags;
  console.error('NCA index not found. Run: nca scan .');
  process.exit(1);
}

export function ensureIndexed(repoRoot: string, options: EnsureIndexedOptions): void {
  const dbPath = resolveDbPath(repoRoot);
  if (fs.existsSync(dbPath)) return;

  if (options.fromHook) {
    console.log([
      '',
      '⚠️  No NCA index found for this repo.',
      '',
      'To get context-aware assistance, run one of:',
      '  nca ask "your question" --yes',
      '  nca ask "your question" --vault <path>',
      '',
      'Or set up manually:',
      '  nca scan .',
      '',
      'Continuing without NCA context.',
      '',
    ].join('\n'));
    return;
  }

  if (options.interactive) {
    runSetupWizard(repoRoot, options.originalQuery);
  } else {
    runSilentSetup(repoRoot, options.flags);
  }
}
