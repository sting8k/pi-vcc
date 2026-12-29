import { afterEach, beforeEach, expect, it, spyOn } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Message } from "@earendil-works/pi-ai";
import { expandEntryFile } from "../src/core/drill-down";
import * as jsonl from "../src/core/jsonl";
import { openRecallView, runRecall } from "../src/core/recall-run";
import { parseToolRequest } from "../src/core/recall-request";
import { searchEntriesDetailed } from "../src/core/search-entries";
import { assistantText, assistantWithToolCall, userMsg } from "./fixtures";

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "vcc-interfaces-")); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const message = (id: string, parentId: string | null, message: Message | { role: "system"; content: string }) =>
  ({ type: "message", id, parentId, message });
const hidden = (parentId: string | null) => message("system", parentId, { role: "system", content: "hidden" });
const writeSession = (...entries: unknown[]) => {
  const file = join(dir, "session.jsonl");
  writeFileSync(file, entries.map((entry) => JSON.stringify(entry)).join("\n"));
  return file;
};

it("streams JSONL bytes, including blank lines and an unterminated tail", () => {
  const file = join(dir, "session.jsonl");
  const seen: Buffer[] = [];
  const onLine = (line: Buffer) => {
    expect(Buffer.isBuffer(line)).toBe(true);
    seen.push(Buffer.from(line));
  };
  expect(jsonl.forEachJsonlLine(file, onLine)).toBe(false);
  expect(seen).toEqual([]);
  const split = Buffer.from(`"${"x".repeat(512 * 1024 - 2)}😀"\r`);
  const tail = Buffer.from('"tail"');
  writeFileSync(file, Buffer.concat([split, Buffer.from("\n\n"), tail]));
  expect(jsonl.forEachJsonlLine(file, onLine)).toBe(true);
  expect(seen).toEqual([split, Buffer.alloc(0), tail]);
});

it("returns an uncapped file window at its global index after a hidden message", () => {
  const line = "λ".repeat(30_000);
  const call = assistantWithToolCall("write", { path: "src/out.txt", content: `before\n${line}\nafter` });
  const file = writeSession(hidden(null), message("write", "system", call));
  expect(expandEntryFile(file, 1, "out.txt", false, 1, 1)).toBe(
    `File: src/out.txt\nTool: write\nLines 2-2 (of 3):\n\n${line}` +
    "\n\n--- Use #1:src/out.txt:2 or #1:src/out.txt:2:1 for next 1 lines, #1:src/out.txt:full for complete ---",
  );
});

it("loads the active branch, widens by global index, and keeps the active turn", () => {
  const prompt = "p".repeat(301);
  const first = message("first", null, userMsg("first turn"));
  const system = hidden("first");
  const user = message("user", "system", userMsg(prompt));
  const fork = message("fork", "system", userMsg("other branch"));
  const note = { type: "custom_message", id: "note", parentId: "user", customType: "note", content: "A note" };
  const reply = message("reply", "note", assistantText("done"));
  const file = writeSession(first, system, user, fork, note, reply);
  const manager = { getBranch: () => [first, system, user, note, reply] };
  const view = openRecallView(file, "lineage", manager);
  const preview = view.load(false);
  expect(preview.rendered.map(({ index, role }) => [index, role])).toEqual([[0, "user"], [2, "user"], [2, "ext:note"], [4, "assistant"]]);
  expect(preview.rendered[1].summary).toBe(prompt.slice(0, 300));
  expect(preview.rawMessages[1]).toEqual(user.message);
  expect(view.load(true).rendered[1].summary).toBe(prompt);
  expect(view.currentTurn()).toEqual(new Set([2, 4]));
  const wide = view.widen();
  expect(wide.scope).toBe("all");
  expect(wide.load(false).rendered.map(({ index }) => index)).toEqual([0, 2, 3, 2, 4]);
  expect(wide.currentTurn()).toEqual(new Set([2, 4]));

  // A new call sees a truncated session. This call keeps its original turn.
  writeFileSync(file, "");
  expect(view.currentTurn()).toEqual(new Set([2, 4]));
  expect(openRecallView(file, "lineage", manager).currentTurn()).toEqual(new Set());
});

it("aborts slow keyword and regex searches instead of returning partial results", () => {
  const rows = Array.from({ length: 4 }, (_, i) => message(String(i), null, userMsg("alpha")));
  const view = openRecallView(writeSession(...rows), "all", { getBranch: () => rows });
  const { rendered, rawMessages } = view.load(false);
  const hints = { nextPage: () => "", outOfRange: () => "" };
  // Advance time between checkpoints instead of sleeping or using a pathological regex.
  let elapsed = 0;
  const clock = spyOn(performance, "now").mockImplementation(() => elapsed += 1501);
  try {
    for (const query of ["alpha", "a.pha"]) {
      const error = "Search aborted: query exceeded 3000ms";
      expect(() => searchEntriesDetailed(rendered, rawMessages, query)).toThrow(error);
      expect(() => runRecall(parseToolRequest({ query }), view, hints)).toThrow(error);
    }
  } finally {
    clock.mockRestore();
  }
});
