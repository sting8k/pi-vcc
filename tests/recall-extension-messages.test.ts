/**
 * Extension messages (`custom_message` entries) in recall, issue #77.
 *
 * They are not counted, so `#N` of the entries around them never moves. Recall
 * shows one under the `#N` of the entry it came after, or of the first entry
 * after it when nothing shown comes before.
 */
import { describe, it, expect, afterEach, beforeEach } from "bun:test";
import { mkdtempSync, writeFileSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { registerRecallTool } from "../src/tools/recall";
import { buildGlobalIndexById } from "../src/core/global-indices";

let dir: string;
let previousConfig: string | undefined;

const setConfig = (config: Record<string, unknown>) =>
  writeFileSync(process.env.PI_VCC_CONFIG_PATH!, JSON.stringify(config));

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "pi-vcc-ext-"));
  previousConfig = process.env.PI_VCC_CONFIG_PATH;
  process.env.PI_VCC_CONFIG_PATH = join(dir, "config.json");
  setConfig({});
});

afterEach(() => {
  if (previousConfig === undefined) delete process.env.PI_VCC_CONFIG_PATH;
  else process.env.PI_VCC_CONFIG_PATH = previousConfig;
  rmSync(dir, { recursive: true, force: true });
});

const msg = (id: string, parentId: string | null, role: string, content: unknown) =>
  ({ type: "message", id, parentId, message: { role, content } });
const ext = (id: string, parentId: string | null, customType: string, content: unknown) =>
  ({ type: "custom_message", id, parentId, customType, content, display: true });

const recall = async (entries: any[], params: Record<string, unknown>, branch?: string[]) => {
  const file = join(dir, "session.jsonl");
  writeFileSync(file, entries.map((e) => JSON.stringify(e)).join("\n") + "\n", "utf8");
  let tool: any;
  registerRecallTool({ registerTool: (t: any) => { tool = t; } } as any);
  const ids = branch ?? entries.map((e) => e.id);
  const result = await tool.execute("call", params, undefined, undefined, {
    sessionManager: {
      getSessionFile: () => file,
      getBranch: () => ids.map((id) => ({ id })),
      getEntries: () => entries.map((e) => ({ id: e.id })),
    },
  });
  return result.content[0].text as string;
};

/** The session from the issue: two extension messages after the assistant's reply. */
const issueSession = () => [
  msg("m1", null, "user", "Start the migration work."),
  msg("m2", "m1", "assistant", "On it."),
  ext("c1", "m2", "chat-inbound", "From Slack: deploy the canary to staging-eu-2 first, not prod"),
  ext("c2", "c1", "job-done", "[job migrate-3] finished exit=1, verdict=fail: column ledger_id missing"),
  msg("m3", "c2", "assistant", "Noted."),
  msg("m4", "m3", "user", "What is left to do today?"),
];

describe("vcc_recall and extension messages", () => {
  it("finds one by its text, under the #N of the entry it came after", async () => {
    const out = await recall(issueSession(), { query: "ledger_id" });
    expect(out).toContain("1 matches");
    expect(out).toContain("#1 [ext:job-done] [job migrate-3] finished exit=1, verdict=fail: column ledger_id missing");
  });

  it("expand of that entry shows the entry and the messages after it, in order", async () => {
    const out = await recall(issueSession(), { expand: [1] });
    const reply = out.indexOf("#1 [assistant] On it.");
    const chat = out.indexOf("#1 [ext:chat-inbound] From Slack: deploy the canary to staging-eu-2 first, not prod");
    const job = out.indexOf("#1 [ext:job-done] [job migrate-3]");
    expect(reply).toBeGreaterThan(-1);
    expect(chat).toBeGreaterThan(reply);
    expect(job).toBeGreaterThan(chat);
    expect(out).not.toContain("Noted.");
  });

  it("does not move the #N of later entries", async () => {
    const out = await recall(issueSession(), { range: [1, 2] });
    expect(out).toContain("#1 [assistant] On it.");
    expect(out).toContain("#1 [ext:job-done]");
    expect(out).toContain("#2 [assistant] Noted.");
    expect(out.indexOf("#1 [ext:job-done]")).toBeLessThan(out.indexOf("#2 [assistant] Noted."));
  });

  it("a summary ref for an extension message expands to its text", async () => {
    const entries = issueSession();
    const ref = buildGlobalIndexById(entries).get("c2");
    expect(ref).toBe(1);
    expect(await recall(entries, { expand: [ref] })).toContain("column ledger_id missing");
  });

  it("leaves out the types listed in skipCustomTypes", async () => {
    setConfig({ skipCustomTypes: ["job-done"] });
    const entries = issueSession();
    expect(await recall(entries, { query: "ledger_id" })).toContain("No matches");
    const expanded = await recall(entries, { expand: [1] });
    expect(expanded).toContain("[ext:chat-inbound]");
    expect(expanded).not.toContain("ledger_id");
  });

  it("leaves out the output of /pi-vcc-recall and messages with no text", async () => {
    const entries = [
      msg("m1", null, "user", "Start the migration work."),
      msg("m2", "m1", "assistant", "On it."),
      ext("r1", "m2", "vcc-recall", "1 matches:\n\n#0 [user] Start the migration work."),
      ext("e1", "r1", "pi-vcc-auto-continue", []),
      msg("m3", "e1", "user", "Next question."),
    ];
    expect(await recall(entries, { query: "migration" })).toContain("1 matches");
    const expanded = await recall(entries, { expand: [1] });
    expect(expanded).toContain("#1 [assistant] On it.");
    expect(expanded).not.toContain("[ext:");
  });

  it("follows the parent chain, not file order, so a message stays on its own path", async () => {
    // m2 was retried as m3; a job result for the first attempt was written
    // after m3, so the entry before it in the file is on the other branch.
    const entries = [
      msg("m1", null, "user", "Run the import."),
      msg("m2", "m1", "assistant", "First attempt."),
      msg("m3", "m1", "assistant", "Second attempt."),
      ext("c1", "m2", "job-done", "import finished with 4012 rows"),
      msg("m4", "m3", "user", "And now?"),
    ];
    const all = await recall(entries, { query: "4012", scope: "all" });
    expect(all).toContain("#1 [ext:job-done] import finished with 4012 rows");

    // On the active path it is not there: recall says so and answers from the other branch.
    const onPath = ["m1", "m3", "m4"];
    expect(await recall(entries, { expand: [2] }, onPath)).not.toContain("4012");
    const active = await recall(entries, { query: "4012" }, onPath);
    expect(active.startsWith("Nothing on the current conversation path")).toBe(true);
    expect(active).toContain("#1 [ext:job-done]");
  });

  it("goes through entries that are not counted to find the entry it came after", async () => {
    const entries = [
      msg("m1", null, "user", "Start."),
      msg("m2", "m1", "assistant", "Working."),
      { type: "compaction", id: "k1", parentId: "m2", firstKeptEntryId: "m2", summary: "s" },
      ext("c1", "k1", "job-done", "nightly build 7741 passed"),
      msg("m3", "c1", "user", "Thanks."),
    ];
    expect(await recall(entries, { query: "7741" })).toContain("#1 [ext:job-done] nightly build 7741 passed");
  });

  it("leaves the order of the other hits as it was", async () => {
    // "alpha" is the rarer word among the counted entries, so #1 ranks first.
    // Two extension messages with "alpha" must not make it the common word.
    const counted = [
      msg("m1", null, "user", "notes please"),
      msg("a", "m1", "assistant", "alpha note"),
      msg("b", "a", "assistant", "beta note"),
      msg("c", "b", "assistant", "beta list"),
    ];
    const plain = [...counted, msg("z", "c", "user", "next")];
    const withExt = [
      ...counted,
      ext("x1", "c", "job-done", "alpha run"),
      ext("x2", "x1", "job-done", "alpha run"),
      msg("z", "x2", "user", "next"),
    ];
    const others = (out: string) => [...out.matchAll(/^#(\d+) \[(?!ext:)/gm)].map((m) => Number(m[1]));
    const before = others(await recall(plain, { query: "alpha beta" }));
    expect(before).toEqual([1, 2, 3]);
    const after = await recall(withExt, { query: "alpha beta" });
    expect(others(after)).toEqual(before);
    expect(after).toContain("#3 [ext:job-done] alpha run");
  });

});

/**
 * A message that opens a session (a handoff note) has no entry to come after.
 * It is shown under the first entry after it instead, so `#N` still never moves.
 */
describe("an extension message with no shown entry before it", () => {
  const handoffSession = () => [
    ext("c1", null, "handoff", "handoff note KICKOFFTOKEN42"),
    msg("u1", "c1", "user", "continue"),
    ext("c2", "u1", "job-done", "build 5150 done"),
    msg("a1", "c2", "assistant", "ok"),
    msg("u2", "a1", "user", "next"),
  ];
  /** Every part is in the output, in this order. */
  const inOrder = (out: string, ...parts: string[]) => {
    const at = parts.map((p) => out.indexOf(p));
    return at.every((pos, i) => pos >= 0 && (i === 0 || pos > at[i - 1]));
  };

  it("is found under the first entry after it, and read before that entry", async () => {
    const entries = handoffSession();
    expect(await recall(entries, { query: "KICKOFFTOKEN42" })).toContain("#0 [ext:handoff] handoff note KICKOFFTOKEN42");

    const range = await recall(entries, { range: [0, 1] });
    expect(inOrder(range, "#0 [ext:handoff]", "#0 [user] continue", "#0 [ext:job-done]", "#1 [assistant] ok")).toBe(true);

    const expanded = await recall(entries, { expand: [0] });
    expect(inOrder(expanded, "#0 [ext:handoff] handoff note KICKOFFTOKEN42", "#0 [user] continue", "#0 [ext:job-done] build 5150 done")).toBe(true);
    expect(expanded.match(/\[ext:handoff\]/g)).toHaveLength(1);

    expect(buildGlobalIndexById(entries).get("c1")).toBe(0);
  });

  it("goes through entries that are not counted or not shown", async () => {
    const entries = [
      { type: "model_change", id: "k0", parentId: null },
      ext("c1", "k0", "handoff", "handoff note 9931"),
      msg("s1", "c1", "system", "tool loadout"),
      ext("c2", "s1", "job-done", "warmup 4477 finished"),
      msg("m1", "c2", "user", "Hello."),
      msg("m2", "m1", "assistant", "Hi."),
      msg("m3", "m2", "user", "Next."),
    ];
    expect(await recall(entries, { query: "9931" })).toContain("#1 [ext:handoff] handoff note 9931");
    expect(await recall(entries, { query: "4477" })).toContain("#1 [ext:job-done] warmup 4477 finished");
    expect(await recall(entries, { range: [0, 2] })).toContain("#2 [assistant] Hi.");
  });

  it("keeps the #N of the first branch when the first prompt was edited", async () => {
    const entries = [
      ext("c1", null, "handoff", "handoff note KICKOFFTOKEN42"),
      msg("u1", "c1", "user", "first wording"),
      msg("a1", "u1", "assistant", "answer one"),
      msg("u1b", "c1", "user", "second wording"),
      msg("a2", "u1b", "assistant", "answer two"),
      msg("u3", "a2", "user", "next"),
    ];
    const onPath = ["c1", "u1b", "a2", "u3"];
    // The message is on the active path, so no "other branches" note.
    const found = await recall(entries, { query: "KICKOFFTOKEN42" }, onPath);
    expect(found.startsWith("1 matches")).toBe(true);
    expect(found).toContain("#0 [ext:handoff]");

    const range = await recall(entries, { range: [0, 2] }, onPath);
    expect(range).toContain("#0 [ext:handoff]");
    expect(range).toContain("#2 [user] second wording");
    expect(range).not.toContain("first wording");

    // #0 itself is the abandoned prompt: expand says so and shows both.
    const expanded = await recall(entries, { expand: [0] }, onPath);
    expect(expanded).toContain("#0 is not on the current conversation path");
    expect(expanded).toContain("#0 [user] first wording");
    expect(expanded.match(/\[ext:handoff\]/g)).toHaveLength(1);
  });

  it("is not reached through a !! command, which recall does not show", async () => {
    const hidden = (id: string, parentId: string) =>
      ({ type: "message", id, parentId, message: { role: "bashExecution", command: "ls", output: "x", exitCode: 0, excludeFromContext: true } });
    const entries = [
      ext("c1", null, "handoff", "handoff note 9931"),
      hidden("b1", "c1"),
      msg("m1", "b1", "user", "Hello."),
      hidden("b2", "m1"),
      ext("c2", "b2", "job-done", "warmup 4477 finished"),
      msg("m2", "c2", "assistant", "Hi."),
    ];
    const expanded = await recall(entries, { expand: [1] });
    expect(inOrder(expanded, "#1 [ext:handoff] handoff note 9931", "#1 [user] Hello.", "#1 [ext:job-done] warmup 4477 finished")).toBe(true);
    const refs = buildGlobalIndexById(entries);
    expect(["c1", "m1", "c2", "m2"].map((id) => refs.get(id))).toEqual([1, 1, 1, 3]);
  });

  it("stays out when no shown entry comes after it either", async () => {
    const entries = [
      msg("m1", null, "user", "Hello."),
      msg("m2", "m1", "assistant", "Hi."),
      msg("s1", null, "system", "tool loadout"),
      ext("c1", "s1", "job-done", "orphan result 9931"),
    ];
    expect(await recall(entries, { query: "9931" }, ["m1", "m2"])).toContain("No matches");
    expect(await recall(entries, { query: "9931", scope: "all" })).toContain("No matches");
  });
});
