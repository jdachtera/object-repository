/**
 * Looking for one text in another, where both may be long and somebody else's.
 */

/** Up to this length the JavaScript engine's own search is the faster one, whatever the texts. */
const SHORT = 64;

/**
 * `text.indexOf(find, from)`, in a time that grows with the length of both and no more. The engine's own compares a long
 * `find` anew at every place: 10,000 times "a" with a "b" in the middle, looked for in 500 KB of "a", held a server for two
 * seconds, for each record. Here (Knuth, Morris and Pratt) no character of `text` is looked at again.
 */
export function indexOfText(text: string, find: string, from = 0): number {
  if (find.length <= SHORT) return text.indexOf(find, from);
  if (find.length > text.length - from) return -1;
  // By how much of `find` was found when the next character differs: the longest beginning of it that what was found ends in.
  const kept = new Uint32Array(find.length);
  for (let at = 1, held = 0; at < find.length; at++) {
    const char = find.charCodeAt(at);
    while (held > 0 && find.charCodeAt(held) !== char) held = kept[held - 1]!;
    if (find.charCodeAt(held) === char) held++;
    kept[at] = held;
  }
  for (let at = from, held = 0; at < text.length; at++) {
    const char = text.charCodeAt(at);
    while (held > 0 && find.charCodeAt(held) !== char) held = kept[held - 1]!;
    if (find.charCodeAt(held) === char && ++held === find.length) return at - held + 1;
  }
  return -1;
}

/** `text` with `by` in the place of each `find`, as `text.split(find).join(by)` has it. */
export function replaceText(text: string, find: string, by: string): string {
  if (find.length <= SHORT) return text.split(find).join(by);
  const pieces: string[] = [];
  let from = 0;
  for (let at = indexOfText(text, find); at >= 0; at = indexOfText(text, find, from)) {
    pieces.push(text.slice(from, at));
    from = at + find.length;
  }
  return pieces.length ? [...pieces, text.slice(from)].join(by) : text;
}

/** The longest text a store is asked to look for within others, or to replace in them: each compares as the engine's own does. */
export const LONGEST_FOUND_BY_STORE = 200;
