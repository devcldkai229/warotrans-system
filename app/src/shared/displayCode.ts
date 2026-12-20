const GUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;

/** Database ids mean nothing to the people on the floor: they read codes and names. */
export function hideIds(text: string): string {
  return text.includes('-') ? text.replace(GUID, '—') : text;
}

/** The first value that is a code or a name, never a database id. */
export function displayCode(...values: (string | null | undefined)[]): string {
  return values.find(value => value?.trim() && hideIds(value) === value)?.trim() ?? '—';
}
