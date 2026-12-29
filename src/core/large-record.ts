import { readSync } from "node:fs";
import type { RecordLocation } from "./jsonl";

export function readBytes(fd: number, buffer: Buffer, offset: number): Buffer {
  let pos = 0;
  while (pos < buffer.length) {
    const n = readSync(fd, buffer, pos, buffer.length - pos, offset + pos);
    if (!n) throw new Error("Session file truncated while reading recall entries");
    pos += n;
  }
  return buffer;
}

const CHUNK = 128 * 1024;
const SPILL_BYTES = 8 * 1024;

// End at a UTF-8 and JSON escape boundary. Leave a possible escaped low
// surrogate with its high surrogate so byte counts on the pieces still add up.
function boundary(bytes: Buffer): number {
  let end = bytes.length - 1;
  while (end > 0 && (bytes[end] & 0xc0) === 0x80) end--;
  if (end === 0) return bytes.length;
  function escapeAt(i: number) {
    if (bytes[i] !== 92) return false;
    let first = i;
    while (bytes[first - 1] === 92) first--;
    return (i - first) % 2 === 0;
  }
  const slash = bytes.lastIndexOf(92, end - 1);
  if (slash > end - 6 && escapeAt(slash) && (slash === end - 1 || bytes[slash + 1] === 117)) end = slash;
  if (escapeAt(end - 6) && bytes[end - 5] === 117 && /d[89ab]/i.test(bytes.toString("ascii", end - 4, end - 2))) end -= 6;
  return end;
}

function* decode(fd: number, offset: number, end: number, preview = false) {
  const buffer = Buffer.allocUnsafe(Math.min(CHUNK, end - offset));
  while (offset < end) {
    const bytes = readBytes(fd, buffer.subarray(0, preview ? 2048 : end - offset), offset);
    let n = offset + bytes.length === end ? bytes.length : boundary(bytes);
    if (preview) {
      // Keep enough for a 300-character list preview, even if every code
      // unit uses a six-byte escape. Most values need only the ASCII prefix.
      const ascii = !/[\\\x80-\xff]/.test(bytes.toString("latin1", 0, 301));
      n = ascii ? 301 : boundary(bytes.subarray(0, 2048));
      preview = false;
    }
    const raw = bytes.toString("utf8", 0, n);
    offset += n;
    yield { value: /[\\\x00-\x1f]/.test(raw) ? JSON.parse(`"${raw}"`) as string : raw, offset };
  }
}

/** A JSON string can itself exceed V8's maximum string length. Leave the
 * structural JSON to JSON.parse. Keep a preview of each long scalar and a
 * request-local reference to the rest, even for arrays of long text parts.
 * Validate the whole value, including discarded image data and unfinished tails. */
export function largeRecord(fd: number, at: RecordLocation, marker: string) {
  const end = at.offset + at.length;
  const buffer = Buffer.allocUnsafe(CHUNK);
  const pieces: string[] = [];
  let from = at.offset;
  let start = -1;
  let escaped = false;
  const copyUntil = (to: number) => {
    pieces.push(readBytes(fd, Buffer.allocUnsafe(to - from), from).toString("utf8"));
  };
  for (let pos = at.offset; pos < end; pos += CHUNK) {
    const bytes = readBytes(fd, buffer.subarray(0, end - pos), pos);
    for (let i = bytes.indexOf(34); i !== -1; i = bytes.indexOf(34, i + 1)) {
      let k = i;
      while (bytes[k - 1] === 92) k--;
      if (Boolean((i - k) % 2) !== (k === 0 && escaped)) continue;
      const quote = pos + i;
      if (start === -1) { start = quote + 1; continue; }
      if (quote - start > SPILL_BYTES) {
        copyUntil(start - 1);
        let prefix: string | undefined;
        let rest = start;
        for (const part of decode(fd, start, quote, true)) {
          if (prefix === undefined) { prefix = part.value; rest = part.offset; }
        }
        pieces.push(JSON.stringify(`${prefix}${marker}${rest}:${quote}\0`));
        from = quote + 1;
      }
      start = -1;
    }
    let k = bytes.length;
    while (bytes[k - 1] === 92) k--;
    escaped = Boolean((bytes.length - k) % 2) !== (k === 0 && escaped);
  }
  if (start !== -1) throw new SyntaxError("Unterminated JSON string");
  copyUntil(end);
  return JSON.parse(pieces.join(""));
}

export function* stringParts(fd: number, marker: string, text: string): Iterable<string> {
  let pos = 0;
  for (;;) {
    const at = text.indexOf(marker, pos);
    if (at < 0) break;
    yield text.slice(pos, at);
    const end = text.indexOf("\0", at + marker.length);
    const [startByte, endByte] = text.slice(at + marker.length, end).split(":").map(Number);
    for (const part of decode(fd, startByte, endByte)) yield part.value;
    pos = end + 1;
  }
  yield text.slice(pos);
}
