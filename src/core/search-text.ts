import { constants } from "node:buffer";

/** The text source is replayable. A single value in a session can exceed
 * V8's string limit, so do not join parts for ordinary keyword searches. */
export type TextParts = (text: string) => Iterable<string>;

/** A run of base64 characters this long can be encoded data (an image, a file). Shorter
 *  ones (keys, tokens) rarely hold a chance match: a 3-letter term hits about once per
 *  32k random chars. JSON, code and paths break a run with punctuation. */
const BASE64_MIN = 1000;
const BASE64 = new Uint8Array(128);
for (const c of "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/=") BASE64[c.charCodeAt(0)] = 1;
const SPACE = new Uint8Array(65536);
for (let i = 0; i < SPACE.length; i++) if (/\s/.test(String.fromCharCode(i))) SPACE[i] = 1;

function spaces(s: string, previous: number): number {
  let count = 0;
  for (let i = 0; i < s.length; i++) {
    const space = SPACE[s.charCodeAt(i)];
    count += space & ~previous;
    previous = space;
  }
  return count;
}

/** Find encoded runs without retrying a 1000-character regex at every
 * position. A non-alphabet character rules out every start in the preceding
 * 999 characters. Carry only counts across chunk boundaries. */
export function inspectText(prefix: string, text: string, suffix: string, parts: TextParts) {
  let length = 1 + spaces(prefix, 0);
  let space = 1;
  let offset = 0;
  let run = 0, digits = 0, upper = 0, lower = 0;
  const encoded: number[] = [];
  function finish(end: number) {
    if (run >= BASE64_MIN && digits >= run * 0.05 && upper >= run * 0.15 && lower >= run * 0.15) {
      encoded.push(end - run, end);
    }
    run = digits = upper = lower = 0;
  }
  for (const s of parts(text)) {
    if (!s.length) continue;
    length += spaces(s, space);
    space = SPACE[s.charCodeAt(s.length - 1)];
    let i = 0;
    while (i < s.length) {
      if (!run) {
        let k = Math.min(i + BASE64_MIN, s.length) - 1;
        while (k >= i && BASE64[s.charCodeAt(k)]) k--;
        if (k >= i) { i = k + 1; continue; }
      }
      while (i < s.length) {
        const c = s.charCodeAt(i);
        if (!BASE64[c]) break;
        if (c >= 48 && c <= 57) digits++;
        else if (c >= 65 && c <= 90) upper++;
        else if (c >= 97 && c <= 122) lower++;
        run++;
        i++;
      }
      if (i < s.length) { finish(offset + i); i++; }
    }
    offset += s.length;
  }
  finish(offset);
  length += spaces(suffix, space);
  return { length, encoded };
}

function* filteredText(text: string, parts: TextParts, encoded: number[]) {
  let offset = 0;
  let next = 0;
  for (const chunk of parts(text)) {
    let i = 0;
    while (next < encoded.length && encoded[next] < offset + chunk.length) {
      const start = encoded[next] - offset;
      if (start >= 0) yield chunk.slice(i, start) + "…";
      i = encoded[next + 1] - offset;
      if (i > chunk.length) break;
      next += 2;
    }
    if (i < chunk.length) yield chunk.slice(i);
    offset += chunk.length;
  }
}

/** Small documents stay a single string. Only a regex whose width we cannot
 * bound needs to materialize a large subject. Replay instead of joining it. */
export function searchableText(
  text: string, parts: TextParts, encoded: number[], whole: boolean, prefix = "", suffix = "",
): Iterable<string> | null {
  const body = encoded.length ? filteredText(text, parts, encoded) : parts(text);
  if (Array.isArray(body) && body.length === 1) return [prefix + body[0] + suffix];
  function* chunks(source: Iterable<string>) {
    if (prefix) yield prefix;
    yield* source;
    if (suffix) yield suffix;
  }
  if (!whole) return chunks(body);

  // RegExp.input can retain the previous subject while V8 flattens the next.
  // Size one external buffer instead of accumulating JS strings and joining.
  let length = 0;
  let wide = false;
  for (const chunk of chunks(body)) {
    length += chunk.length;
    if (length > constants.MAX_STRING_LENGTH) return null;
    wide ||= /[^\x00-\xff]/.test(chunk);
  }
  const encoding = wide ? "utf16le" : "latin1";
  const buffer = Buffer.allocUnsafe(length * (wide ? 2 : 1));
  let offset = 0;
  for (const chunk of chunks(filteredText(text, parts, encoded))) offset += buffer.write(chunk, offset, encoding);
  if (offset !== buffer.length) throw new Error("Session changed during regex search");
  return [buffer.toString(encoding)];
}

export interface Term {
  term: string;
  global: RegExp;
}

/** Count the same non-overlapping matches as text.match(/.../gi), without
 * keeping a match array. A bounded regex can change its last match as more
 * text arrives, so defer starts inside the overlap until the next chunk. */
export function frequencies(
  chunks: Iterable<string>, terms: Term[], pattern: boolean, checkBudget: (start: number) => void,
) {
  const counts = new Array<number>(terms.length).fill(0);
  // Share one overlap so V8 need not flatten a copy of each chunk per term.
  // Each term resumes after its last match or at its first undecided start.
  const overlap = terms.reduce((max, { term }) => Math.max(max, term.length - 1), 0);
  const starts = new Array<number>(terms.length).fill(0);
  let tail = "";
  const count = (chunk: string, last: boolean) => {
    const start = performance.now();
    const hay = tail + chunk;
    const keepFrom = Math.max(0, hay.length - overlap);
    for (let i = 0; i < terms.length; i++) {
      const { global: re, term } = terms[i];
      const boundary = last ? Infinity : hay.length - term.length + 1;
      let end = starts[i];
      re.lastIndex = end;
      if (pattern) {
        let match;
        while ((match = re.exec(hay)) && match.index < boundary) {
          counts[i]++;
          if (!match[0].length) re.lastIndex++;
          end = re.lastIndex;
        }
      } else {
        while (re.test(hay)) {
          counts[i]++;
          end = re.lastIndex;
        }
      }
      if (!last) starts[i] = Math.max(keepFrom, end, boundary) - keepFrom;
    }
    if (!last) tail = hay.slice(keepFrom);
    checkBudget(start);
  };
  if (Array.isArray(chunks) && chunks.length === 1) count(chunks[0], true);
  else {
    for (const chunk of chunks) count(chunk, false);
    if (pattern) count("", true);
  }
  return counts;
}

/** For unanchored patterns of bounded width, every match is wholly inside
 * a chunk or starts in the last width - 1 positions of a preceding chunk. */
export function matchesParts(chunks: Iterable<string>, re: RegExp, width: number, checkBudget: (start: number) => void) {
  let tail = "";
  for (const chunk of chunks) {
    const start = performance.now();
    const text = tail + chunk;
    const hit = re.test(text);
    checkBudget(start);
    if (hit) return true;
    if (width > 1) tail = text.slice(1 - width);
  }
  return false;
}
