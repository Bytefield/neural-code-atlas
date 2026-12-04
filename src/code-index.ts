import type { Storage } from './storage.js';
import { Scanner, type ScanResult } from './scanner.js';
import { Linker } from './linker.js';

/** Public source positions are one-based. Storage keeps parser positions zero-based. */
export interface CodeMatch {
  name: string;
  file: string;
  line: number;
  type: string;
}

export function searchCode(storage: Storage, query: string, pathFallback = false): CodeMatch[] {
  return lookupCode(storage, query, pathFallback).nodes;
}

export function lookupCode(storage: Storage, query: string, allowPathFallback = true): {
  nodes: CodeMatch[];
  pathFallback: boolean;
} {
  const matches = storage.search(query);
  const nodes = matches.length || !allowPathFallback ? matches : storage.searchByPath(query);
  return {
    nodes: nodes.map(({ name, file, line, type }) => ({ name, file, line: line + 1, type })),
    pathFallback: matches.length === 0 && nodes.length > 0,
  };
}

/** A failed refresh rolls back both symbols and dependency links. */
export function refreshCodeIndex(storage: Storage, root: string): ScanResult {
  return storage.db.transaction(() => {
    const scan = new Scanner(storage).scan(root, { verifyContent: true });
    if (scan.errors) throw new Error(`Index refresh reported ${scan.errors} file errors. Use rg to search the source.`);
    new Linker(storage).link(root);
    return scan;
  }).immediate();
}
