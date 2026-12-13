/** Above this size a marker does not fit next to other text in a check run (limit 65,535). */
const MAX_LENGTH = 60_000;

/** Hidden JSON state for a check run or a comment. Keep IDs, SHAs and counts in it, not text. */
export function encodeState(state: unknown): string {
  const json = JSON.stringify(state).replaceAll("<", "\\u003c").replaceAll(">", "\\u003e");
  const marker = `<!-- pr-agents-state:v1 ${json} -->`;
  if (marker.length > MAX_LENGTH) throw new Error(`the state has ${marker.length} characters; the limit is ${MAX_LENGTH}`);
  return marker;
}

/** Call this only on text that our own App wrote. */
export function decodeState(text: string): unknown | null {
  const last = [...text.matchAll(/<!-- pr-agents-state:v1 ([\s\S]*?) -->/g)].at(-1);
  if (!last) return null;
  try {
    return JSON.parse(last[1]!);
  } catch {
    return null;
  }
}

/** Removes each marker that a model or a PR put into a text. */
export function stripMarkers(text: string): string {
  // Repeat, because a removal can join 2 halves into a new marker.
  for (;;) {
    const next = text.replace(/<!--\s*pr-agents-[\s\S]*?(?:-->|$)/gi, "");
    if (next === text) return text;
    text = next;
  }
}
