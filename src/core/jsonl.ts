import { randomUUID } from "node:crypto";
import { closeSync, openSync, readSync } from "fs";
import { largeRecord, readBytes, stringParts } from "./large-record";

export interface RecordLocation {
  offset: number;
  length: number;
}

const BLOCK = 512 * 1024;

function openJsonl(path: string) {
  try {
    return openSync(path, "r");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw err;
  }
}

/**
 * Stream a JSONL file line-by-line without materializing it as one string.
 * Large sessions can exceed V8's maximum string length before parsing even
 * starts (PR #26), so every reader shares this chunked splitter.
 *
 * Calls `onLine` per line (empty lines included; callers skip them). Returns
 * false when the file does not exist — Pi does not create a new session's
 * JSONL until its first persisted entry — and rethrows other IO errors.
 *
 * Recall supplies its open descriptor and handles oversized lines by offset.
 * A line spanning blocks needs no growing array of copied fragments.
 */
export const forEachJsonlLine = (
  file: string | number,
  onLine: (line: Buffer, at: RecordLocation) => void,
  onLarge?: (at: RecordLocation) => void,
): boolean => {
  const fd = typeof file === "string" ? openJsonl(file) : file;
  if (fd === undefined) return false;
  try {
    const block = Buffer.allocUnsafe(BLOCK);
    let start = 0;
    let offset = 0;
    const line = (end: number) => {
      const at = { offset: start, length: end - start };
      if (onLarge && at.length > BLOCK) onLarge(at);
      else if (start >= offset) onLine(block.subarray(start - offset, end - offset), at);
      else onLine(readBytes(fd, Buffer.allocUnsafe(at.length), start), at);
      start = end + 1;
    };
    for (;;) {
      const n = readSync(fd, block, 0, BLOCK, offset);
      if (!n) break;
      const bytes = block.subarray(0, n);
      for (let i = bytes.indexOf(10); i !== -1; i = bytes.indexOf(10, i + 1)) line(offset + i);
      offset += n;
    }
    // JSONL files normally end with a newline, but preserve a final partial line.
    if (start < offset) line(offset);
  } finally {
    if (typeof file === "string") closeSync(fd);
  }
  return true;
};

export interface SessionFile {
  readonly exists: boolean;
  scan(visit: (entry: any, at: RecordLocation) => void): void;
  read(at: RecordLocation): any;
  parts(text: string): Iterable<string>;
}

/** File positions and deferred strings are valid only within this call. */
export function withSessionFile<T>(path: string, use: (file: SessionFile) => T, eager = false): T {
  const fd = openJsonl(path);
  if (fd === undefined) {
    return use({ exists: false, scan() {}, read: () => undefined, parts: (text) => [text] });
  }
  try {
    let scratch: Buffer | undefined;
    let marker: string | undefined;
    let lastLarge: { at: RecordLocation; entry: unknown } | undefined;
    const read = (at: RecordLocation) => {
      if (at.length <= BLOCK || eager) {
        const buffer = at.length > BLOCK ? Buffer.allocUnsafe(at.length) : (scratch ??= Buffer.allocUnsafe(BLOCK));
        return JSON.parse(readBytes(fd, buffer.subarray(0, at.length), at.offset).toString("utf8"));
      }
      if (lastLarge?.at === at) return lastLarge.entry;
      marker ??= `\u0000${randomUUID()}:`;
      const entry = largeRecord(fd, at, marker);
      lastLarge = { at, entry };
      return entry;
    };
    return use({
      exists: true,
      read,
      parts: (text) => marker && text.includes(marker) ? stringParts(fd, marker, text) : [text],
      scan(visit) {
        const parse = (at: RecordLocation, bytes?: Buffer) => {
          if (!at.length) return;
          let entry;
          try {
            entry = bytes ? JSON.parse(bytes.toString("utf8")) : read(at);
          } catch (err) {
            // Drop corrupt lines as Pi does, but propagate file I/O errors.
            if (err instanceof SyntaxError || (err as NodeJS.ErrnoException).code === "ERR_STRING_TOO_LONG" ||
                (err instanceof RangeError && err.message === "Invalid string length")) return;
            throw err;
          }
          if (entry) visit(entry, at);
        };
        forEachJsonlLine(fd, (bytes, at) => parse(at, bytes), parse);
      },
    });
  } finally {
    closeSync(fd);
  }
}
