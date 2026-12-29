import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { appendFileSync, mkdtempSync, renameSync, rmSync, truncateSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import type { ExtensionAPI, ExtensionToolContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { registerRecallTool } from "../src/tools/recall";
import { isolateConfig } from "./fixtures";

isolateConfig();

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "pi-vcc-recall-changes-")); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const msg = (id: string, parentId: string | null, content: string, role = "assistant") => ({
  type: "message", id, parentId, message: { role, content },
});
type Entry = ReturnType<typeof msg> | {
  type: "compaction";
  id: string;
  parentId: string;
  firstKeptEntryId: string;
  summary: string;
};
const jsonl = (...entries: Entry[]) => entries.map((entry) => JSON.stringify(entry) + "\n").join("");

const makeSession = (...entries: Entry[]) => {
  const file = join(dir, "session.jsonl");
  writeFileSync(file, jsonl(...entries));
  const state = { entries, branch: entries };
  const ctx = { sessionManager: {
    getSessionFile: () => file,
    getEntries: () => state.entries,
    getBranch: () => state.branch,
  } } as unknown as ExtensionToolContext;
  let tool: ToolDefinition | undefined;
  registerRecallTool({ registerTool: (definition: ToolDefinition) => { tool = definition; } } as ExtensionAPI);
  if (!tool) throw new Error("vcc_recall did not register");
  const registered = tool;
  const recall = async (params: Record<string, unknown>) => {
    const { content: [result] } = await registered.execute("call", params, undefined, undefined, ctx);
    if (result?.type !== "text") throw new Error("Expected text from vcc_recall");
    return result.text;
  };
  return { file, state, recall };
};

describe("vcc_recall across calls to the same session", () => {
  it("finds appended matches without losing earlier ones", async () => {
    const { file, state, recall } = makeSession(msg("original", null, "appendtag original"));
    const params = { query: "appendtag" };
    expect(await recall(params)).toContain("#0 [assistant] appendtag original");

    const added = msg("added", "original", "appendtag appended");
    appendFileSync(file, jsonl(added));
    state.entries.push(added);
    const output = await recall(params);
    expect(output).toContain("2 matches");
    expect(output).toContain("#0 [assistant] appendtag original");
    expect(output).toContain("#1 [assistant] appendtag appended");
  });

  it("picks up an incomplete JSONL row when the tail is finished", async () => {
    const { file, state, recall } = makeSession(msg("original", null, "original"));
    const tail = msg("tail", "original", "tailtag € restored");
    const row = Buffer.from(jsonl(tail));
    const split = row.indexOf("€") + 1;
    const params = { query: "tailtag", scope: "all" };
    appendFileSync(file, row.subarray(0, split));
    expect(await recall(params)).toBe('No matches for "tailtag" in session history.');

    appendFileSync(file, row.subarray(split));
    state.entries.push(tail);
    const output = await recall(params);
    expect(output).toContain("1 matches");
    expect(output).toContain("#1 [assistant] tailtag € restored");
  });

  it("drops stale matches on same-size replacement and then truncation", async () => {
    const root = msg("root", null, "original");
    const { file, state, recall } = makeSession(root, msg("tail", root.id, "oldvalue"));
    const params = { query: "value", scope: "all" };
    expect(await recall(params)).toContain("#1 [assistant] oldvalue");

    const replacement = msg("tail", root.id, "newvalue");
    const swap = join(dir, "replacement.jsonl");
    writeFileSync(swap, jsonl(root, replacement));
    renameSync(swap, file);
    state.entries[1] = replacement;
    const updated = await recall(params);
    expect(updated).toContain("#1 [assistant] newvalue");
    expect(updated).not.toContain("oldvalue");

    truncateSync(file, Buffer.byteLength(jsonl(root)));
    state.entries.pop();
    expect(await recall(params)).toBe('No matches for "value" in session history.');
    expect(await recall({ expand: [0] })).toContain("#0 [assistant] original");
  });

  it("uses the new active branch without renumbering or changing scope all", async () => {
    const root = msg("root", null, "original");
    const left = msg("left", root.id, "branchtag left", "user");
    const right = msg("right", root.id, "branchtag right", "user");
    const { state, recall } = makeSession(root, left, right);
    const params = { query: "branchtag" };
    const all = { ...params, scope: "all" };
    state.branch = [root, left];
    const before = await recall(params);
    expect(before).toContain("#1 [user] branchtag left");
    expect(before).not.toContain("branchtag right");
    const both = await recall(all);
    expect(both).toContain("#1 [user] branchtag left");
    expect(both).toContain("#2 [user] branchtag right");

    state.branch = [root, right];
    const after = await recall(params);
    expect(after).toContain("#2 [user] branchtag right");
    expect(after).not.toContain("branchtag left");
    expect(await recall(all)).toBe(both);
  });

  it("searches the start of the current turn after compaction inside it", async () => {
    const root = msg("root", null, "original");
    const turn = msg("turn", root.id, "turntag question", "user");
    const draft = msg("draft", turn.id, "working");
    const { file, state, recall } = makeSession(root, turn, draft);
    const params = { query: "turntag" };
    expect(await recall(params)).toBe('No earlier matches for "turntag"; its 1 match is in the current turn, which is already in your context.');

    const compacted: Entry = {
      type: "compaction", id: "compact", parentId: draft.id,
      firstKeptEntryId: draft.id, summary: "Earlier context",
    };
    const resumed = msg("resumed", compacted.id, "after compaction");
    appendFileSync(file, jsonl(compacted, resumed));
    state.entries.push(compacted, resumed);
    expect(await recall(params)).toContain("#1 [user] turntag question");
    expect(await recall({ expand: [3] })).toContain("#3 [assistant] after compaction");
  });
});
