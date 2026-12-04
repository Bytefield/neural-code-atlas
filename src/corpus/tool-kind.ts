import type { OrientationEvent } from './types.js';

const READ_TOOLS = new Set(['Read', 'Grep', 'Glob', 'LS']);
const WRITE_TOOLS = new Set(['Edit', 'MultiEdit', 'Write']);

export function isReadEvent(event: OrientationEvent): boolean {
  return event.source === 'codex_corpus'
    ? event.tool_kind === 'read' && event.tool_status === 'completed'
    : READ_TOOLS.has(event.tool_name ?? '');
}

export function isWriteEvent(event: OrientationEvent): boolean {
  return event.source === 'codex_corpus'
    ? event.tool_kind === 'write' && event.tool_status === 'completed'
    : WRITE_TOOLS.has(event.tool_name ?? '');
}

export function isShellEvent(event: OrientationEvent): boolean {
  return event.source === 'codex_corpus' ? event.tool_kind === 'shell' : event.tool_name === 'Bash';
}

export function isFileReadEvent(event: OrientationEvent): boolean {
  return event.source === 'codex_corpus' ? isReadEvent(event) : event.tool_name === 'Read';
}
