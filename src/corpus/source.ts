import type { CorpusSource, OrientationEvent } from './types.js';

export function assertCorpusSource(
  requested: CorpusSource | undefined,
  declared: string | undefined,
  events: readonly OrientationEvent[],
  manifestSchema?: string,
): void {
  if (!requested) return;
  const matches = (value: string | undefined, schema: string | undefined) => value === requested ||
    (requested === 'claude_corpus' && value == null &&
      (schema === 'orientation_event_v1' || schema === 'orientation_event_v2'));
  if (!matches(declared, manifestSchema) || events.some(event => !matches(event.source, event.schema_version))) {
    throw new Error(`Corpus contains data outside requested source '${requested}'.`);
  }
}
