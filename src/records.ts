/** Small helpers for reading parsed documents and writing evidence summaries. */

const noteLimit = 4;

export function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

export function withNotes(lead: string, notes: string[]): string {
  if (notes.length === 0) return lead;
  const shown = notes.slice(0, noteLimit);
  const more = notes.length > noteLimit ? `; and ${notes.length - noteLimit} more` : '';
  return `${lead}: ${shown.join('; ')}${more}`;
}
