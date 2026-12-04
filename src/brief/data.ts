import { searchCode } from '../code-index.js';
import { Storage, resolveDbPath } from '../storage.js';

// Brief's document data stays in the existing SQLite databases until migration.
export function openBriefData(repoRoot: string) {
  const storage = new Storage(resolveDbPath(repoRoot));
  return {
    searchSymbols: (term: string) => searchCode(storage, term).map(({ name, file, type, line }) => ({
      name,
      file,
      type,
      // The legacy Brief JSON payload uses zero-based source lines.
      line: line - 1,
    })),
    findLinkedDocs: (symbol: string) => storage.getDocsBySymbol(symbol),
    close: () => storage.close(),
  };
}

export function openBriefVault(vaultRoot: string) {
  const storage = new Storage(resolveDbPath(vaultRoot));
  return {
    search: (term: string, limit: number) => storage.vaultSearch(term, {}, limit),
    get: (notePath: string) => storage.vaultGet(notePath),
    close: () => storage.close(),
  };
}
