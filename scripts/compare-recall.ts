// Run with: bun scripts/compare-recall.ts [baseline-ref]
import { deepStrictEqual } from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI, ExtensionToolContext, ToolDefinition } from "@earendil-works/pi-coding-agent";

const BASELINE = "44b8f05007974d6ca25698caecbb7332317c536c";
const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const baseline = process.argv[2] ?? BASELINE;

const user = (id: string, content: string) => ({
  type: "message",
  id,
  message: { role: "user" as const, content, timestamp: 1 },
});
const call = (id: string, name: string, args: Record<string, unknown>) => ({
  type: "message",
  id,
  message: { role: "assistant", content: [{ type: "toolCall", id: `call-${id}`, name, arguments: args }] },
});

const docs = [
  ...Array.from({ length: 60 }, (_, i) => `packet retry record ${i}`),
  "packet packet packet checksum cache",
  `zero\none\ntwo\n${"prefix ".repeat(50)}packet checksum checksum cache invalidation\nfour\nfive\nsix`,
  "cache expiry and refill",
].map((text, i) => user(`doc-${i}`, text));
const queries = [
  "packet", "packet checksum", "invalidation cache", "Packet packet",
  "packet.*record", "^user ", "Which packet record?", "no_such_token",
  "packet packet cache", "(?=packet)", "checksum|refill", "cache.*missingkey", "[", "packet [", "cache expiry", "the", "record$", "a?", "packet checksum cache",
];

const writes = Array.from({ length: 6 }, (_, i) => call(`write-${i}`, "write", {
  path: `src/file-${i}.ts`,
  content: Array.from({ length: 34 }, (_, j) => `line ${j}`).join("\n"),
}));
const hidden = {
  type: "message", id: "hidden",
  message: { role: "bashExecution", command: "echo hiddenonly", output: "hiddenonly", excludeFromContext: true },
};
const attachment = {
  type: "custom_message", id: "attachment", customType: "job-done",
  content: "attachmentonly checksum complete", display: true,
};
// The longer term starts before the shorter one but crosses a read boundary.
const large = user("large", "0123456789".repeat(13136) + "-----!foobarbaz" +
  " message".repeat(60000) + "\nfinal endmarker");
const active = [
  ...docs, hidden, ...writes, attachment, large,
  user("question", "Which packet record? liveonly branchonly"),
  call("recall", "vcc_recall", { query: "Which packet record?" }),
];
const branch = active.map((entry, i) => ({ ...entry, parentId: active[i - 1]?.id ?? null }));
const offPath = { ...user("alternate", "branchonly alternate wording"), parentId: docs.at(-1)?.id };
const entries = [...branch.slice(0, docs.length), offPath, ...branch.slice(docs.length)];
const offPathIndex = docs.length;
const firstWrite = entries.findIndex((entry) => entry.id === writes[0].id);
const largeIndex = entries.filter((entry) => entry.type === "message").findIndex((entry) => entry.id === large.id);
const toolCases: Record<string, unknown>[] = [
  ...queries.map((query) => ({ query })),
  { query: "foobarbaz bar" },
  { query: "foobarb.z" },
  { query: "foo.*baz" },
  { query: "final endmarker" },
  { query: "endmarker absent?" },
  { range: [largeIndex, largeIndex] },
  { expand: [largeIndex] },
  { query: "packet", page: 2, scope: "all" },
  { query: "packet", page: 10 },
  { query: "packet.*record", page: 11 },
  { query: "branchonly" },
  { query: "branchonly", scope: "all" },
  { query: "liveonly" },
  { query: "hiddenonly", scope: "all" },
  { query: "attachmentonly" },
  { query: "attachmentonly checksum" },
  { query: "branchonly|liveonly" },
  { query: "^user .*branchonly", scope: "all" },
  { query: "packet|liveonly", page: 10 },
  { expand: [firstWrite, firstWrite, 1] },
  { expand: [offPathIndex, firstWrite + writes.length - 1] },
  { expand: [offPathIndex + 1] },
  { range: [0, offPathIndex], page: 1 },
  { range: [0, offPathIndex], page: 2 },
  { range: [offPathIndex, offPathIndex] },
  { mode: "touched" },
  { mode: "touched", page: 2 },
  { query: `#${firstWrite}:file-0.ts` },
  { query: `#${firstWrite}:file-0.ts:full` },
  { query: `#${firstWrite}:file-0.ts:29:3` },
  { query: `#${firstWrite}:file-0.ts:33:3` },
  { query: `#${firstWrite}:file-0.ts:39:3` },
  {},
];

const compare = (label: string, current: unknown, expected: unknown) => {
  try {
    deepStrictEqual(current, expected);
  } catch (error) {
    console.error(`Recall mismatch for ${label} (actual: current tree, expected: ${baseline})`);
    throw error;
  }
};

const register = (registerTool: typeof import("../src/tools/recall").registerRecallTool) => {
  let tool: ToolDefinition | undefined;
  registerTool({ registerTool: (definition: ToolDefinition) => { tool = definition; } } as ExtensionAPI);
  if (!tool) throw new Error("vcc_recall did not register");
  return tool;
};

// Keep the archive under the repo so both versions resolve the same node_modules.
const dir = mkdtempSync(join(root, ".pi-vcc-compare-"));
try {
  const git = (args: string[]) => execFileSync("git", args, { cwd: root });
  const tree = git(["rev-parse", "--verify", "--end-of-options", `${baseline}^{tree}`]).toString().trim();
  const archive = join(dir, "src.tar");
  git(["archive", "--format=tar", `--output=${archive}`, tree, "src"]);
  execFileSync("tar", ["-xf", archive, "-C", dir]);

  const file = join(dir, "session.jsonl");
  writeFileSync(file, entries.map((entry) => JSON.stringify(entry) + "\n").join(""));
  process.env.PI_VCC_CONFIG_PATH = join(dir, "config.json");
  const context = (): ExtensionToolContext => ({ sessionManager: {
    getSessionFile: () => file,
    getBranch: () => structuredClone(branch),
    getEntries: () => structuredClone(entries),
  } }) as unknown as ExtensionToolContext;

  const currentSearch = await import("../src/core/search-entries");
  const baselineSearch: typeof currentSearch = await import(join(dir, "src/core/search-entries.ts"));
  const search = (run: typeof currentSearch.searchEntriesDetailed, query: string) => {
    const messages = docs.map(({ message }) => ({ ...message }));
    // Carry session ids through each hit as well as comparing its global #N.
    const rendered = docs.map(({ id, message }, index) => ({
      id, index, role: message.role, summary: message.content.slice(0, 300),
    }));
    return run(rendered, messages, query);
  };
  for (const query of queries) {
    compare(`search ${JSON.stringify(query)}`,
      search(currentSearch.searchEntriesDetailed, query),
      search(baselineSearch.searchEntriesDetailed, query));
  }

  const currentTool = register((await import("../src/tools/recall")).registerRecallTool);
  const baselineTool = register((await import(join(dir, "src/tools/recall.ts"))).registerRecallTool);
  for (const params of toolCases) {
    compare(`tool ${JSON.stringify(params)}`,
      await currentTool.execute("recall", params, undefined, undefined, context()),
      await baselineTool.execute("recall", params, undefined, undefined, context()));
  }
  console.log(`Recall matches ${baseline} for ${queries.length} searches and ${toolCases.length} tool calls.`);
} finally {
  rmSync(dir, { recursive: true, force: true });
}
