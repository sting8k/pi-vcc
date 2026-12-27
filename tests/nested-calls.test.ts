import { describe, it, expect } from "bun:test";
import { mkdtempSync, writeFileSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import type { Message } from "@earendil-works/pi-ai";
import { compile } from "../src/core/summarize";
import { compileBrief } from "../src/core/brief";
import { normalize } from "../src/core/normalize";
import { rankBriefBlocks, selectRankedBriefBlocks } from "../src/core/rank";
import { extractCommits } from "../src/extract/commits";
import { extractTrackedCommands } from "../src/extract/tracked-commands";
import { renderMessage } from "../src/core/render-entries";
import { searchEntries } from "../src/core/search-entries";
import { registerRecallTool } from "../src/tools/recall";
import type { NestedCall, NormalizedBlock } from "../src/types";
import { assistantText, userMsg, isolateConfig } from "./fixtures";

isolateConfig();

// A codemode call: the model writes a script, the script calls tools. Pi
// records the calls that ran as `nestedCalls` on the script's result message.

const SCRIPT = [
  'const files = ["src/a.ts", "src/b.ts"];',
  "const out = await Promise.all(files.map((path) => tools.read({ path })));",
  'const r = await tools.bash({ command: "bun test tests/a.test.ts" });',
  'await tools.write({ path: "notes/result.md", content: "# Result\\n" + r.output });',
].join("\n");

const CALLS = [
  { id: "c1/1", name: "read", arguments: { path: "src/a.ts" }, status: "ok" },
  { id: "c1/2", name: "read", arguments: { path: "src/b.ts" }, status: "ok" },
  { id: "c1/3", name: "bash", arguments: { command: "bun test tests/a.test.ts" }, status: "ok" },
  { id: "c1/4", name: "write", arguments: { path: "notes/result.md", content: "# Result\n3 pass" }, status: "ok" },
];

const scriptCall = (id: string, code = SCRIPT): any => ({
  role: "assistant",
  content: [{ type: "toolCall", id, name: "codemode", arguments: { code } }],
  timestamp: 0,
});

const scriptResult = (id: string, calls: unknown[] = CALLS, complete = true): any => ({
  role: "toolResult",
  toolCallId: id,
  toolName: "codemode",
  content: [{ type: "text", text: "Script completed in 1.2s\nsaved" }],
  isError: false,
  timestamp: 0,
  nestedCalls: { calls, complete },
});

const script = (code: string, nested?: NestedCall[]): NormalizedBlock =>
  ({ kind: "tool_call", name: "codemode", args: { code }, sourceIndex: 7, ...(nested ? { nested } : {}) });

// Summary text with wrapped lines (wrapLongLines, 120 chars) rejoined.
const unwrap = (s: string) => s.replace(/\n[ \t]+/g, " ");

describe("summary: calls made from a script", () => {
  it("shows them on the script's line and counts their files, through the whole pipeline", () => {
    const out = unwrap(compile({ messages: [userMsg("check a and b"), scriptCall("c1"), scriptResult("c1")] }));
    expect(out).toContain(
      '* codemode: read "src/a.ts", read "src/b.ts", bash "bun test tests/a.test.ts", write "notes/result.md" (#1)',
    );
    expect(out).toContain("- Modified: notes/result.md");
    expect(out).toContain("- Read: src/a.ts, src/b.ts");
  });

  it("takes them only from the call's own result, not from a later result reusing the id", () => {
    const blocks = normalize([scriptCall("c1"), assistantText("interrupted"), scriptResult("c1")]);
    expect(blocks[0]).toEqual({ kind: "tool_call", name: "codemode", args: { code: SCRIPT }, sourceIndex: 0 });
  });

  it("collapses repeated calls and counts the ones past the line budget", () => {
    const fetches: NestedCall[] = Array.from({ length: 3 }, () => ({ name: "web_fetch", args: { url: "https://example.com" } }));
    expect(compileBrief([script(SCRIPT, fetches)])).toBe("[assistant]\n* codemode: web_fetch x3 (#7)");

    const long: NestedCall[] = Array.from({ length: 6 }, (_, i) => ({ name: "bash", args: { command: `echo ${i} ${"x".repeat(100)}` } }));
    const line = compileBrief([script(SCRIPT, long)]);
    expect(line).toContain('bash "echo 0 ');
    expect(line).toContain('bash "echo 3 ');
    expect(line).not.toContain('bash "echo 4 ');
    expect(line).toEndWith(", +2 more (#7)");
  });

  it("shows a `// @goal:` the script opens with, and not one further down", () => {
    const goal = '// @options: {"timeout_ms": 60000}\n// @goal: Inspect the integration\nconst a = 1;';
    expect(compileBrief([script(goal, [{ name: "read", args: { path: "a.ts" } }])]))
      .toContain('* codemode: read "a.ts" | goal: Inspect the integration (#7)');
    expect(compileBrief([script(goal)])).toContain("* codemode | goal: Inspect the integration (#7)");
    expect(compileBrief([script("const a = 1;\n// @goal: not the opening comment")])).toContain('* codemode "const a = 1;" (#7)');
  });

  it("falls back to the script's first real line when no call was recorded", () => {
    const out = compileBrief([script(`// @options: {"timeout_ms": 60000}\n\n${SCRIPT}`)]);
    expect(out).toContain('* codemode "const files = ["src/a.ts", "src/b.ts"];" (#7)');
  });

  it("ranks a script by its most valuable call, so a tight summary keeps it as it would keep that call", () => {
    const blocks: NormalizedBlock[] = [
      script("// edits a file", [{ name: "read", args: { path: "src/a.ts" } }, { name: "edit", args: { path: "src/a.ts" } }]),
      script("// fetches a page", [{ name: "web_fetch", args: { url: "https://example.com" } }]),
      { kind: "tool_call", name: "web_fetch", args: { url: "https://example.com/2" } },
    ];
    const [editing, fetching] = rankBriefBlocks(blocks, { fileOps: { modifiedFiles: ["src/a.ts"] } });
    expect(editing.reasons).toEqual(["recency", "edit-tool", "hook-modified-file"]);
    expect(fetching.reasons).toEqual(["recency", "tool-call"]);
    // Room for one block: the oldest wins, because it holds the edit.
    expect(selectRankedBriefBlocks(blocks, { maxBlocks: 1, preserveRecentBlocks: 0 })).toEqual([blocks[0]]);
  });

  it("counts a nested bash call for commits and tracked commands", () => {
    const blocks = [script(SCRIPT, [
      { name: "bash", args: { command: 'git commit -m "feat: add result notes"' } },
      { name: "bash", args: { command: "kubectl get pods -n staging" } },
    ])];
    expect(extractCommits(blocks)).toEqual([{ hash: undefined, message: "feat: add result notes" }]);
    expect([...extractTrackedCommands(blocks, ["kubectl"]).byCommand.get("kubectl")!]).toEqual(["kubectl get pods -n staging"]);
  });
});

describe("recall: scripts and the calls they made", () => {
  const query = "bluebird";
  const recallCode = 'text(await tools.vcc_recall({ query: "bluebird" }))';
  const recallCall = { id: "c1/1", name: "vcc_recall", arguments: { query }, status: "ok" };
  const detail = { id: "c1/1", name: "vcc_recall", args: JSON.stringify({ query }), status: "ok" };
  const search = (messages: Message[], term = query) =>
    searchEntries(messages.map((m, i) => renderMessage(m, i)), messages, term);

  it("keeps the original hit when Codemode repeats a search", () => {
    const messages = [userMsg("bluebird crashed")];
    for (let i = 0; i < 4; i++) {
      const result = scriptResult("c1", [recallCall]);
      result.details = { calls: [detail] };
      result.content[0].text = '1 match for "bluebird": crashed';
      messages.push(scriptCall("c1", recallCode), result);
      expect(search(messages).map(h => h.index)).toEqual([0]);
    }
    expect(search(messages, "crash.*")).toHaveLength(1);
    expect(search(messages, "^assistant|^tool_result")).toHaveLength(0);
    expect(search(messages, "")).toHaveLength(9);
    messages.push(userMsg("bluebird recovered"));
    expect(search(messages, "recovered")[0].index).toBe(9);
  });

  it("keeps other text and calls in the same assistant message", () => {
    const call = scriptCall("c1", recallCode);
    call.content.push({ type: "text", text: "checking" }, ...scriptCall("c2", 'text("another")').content);
    const messages = [call, scriptResult("c1", [recallCall, { ...recallCall, id: "c1/2", status: "error" }])];
    expect(search(messages)).toHaveLength(0);
    expect(search(messages, "checking")).toHaveLength(1);
    expect(search(messages, "another")[0].summary).not.toContain(query);
    expect(call.content).toHaveLength(3);
  });

  it("keeps scripts when the record is mixed, incomplete or unmatched", () => {
    for (const result of [
      scriptResult("c1", [recallCall, CALLS[1]]),
      scriptResult("c1", [recallCall], false),
      scriptResult("c1", [{ ...recallCall, status: "unfinished" }]),
      scriptResult("c1", [recallCall, null]),
      scriptResult("c1", []),
      scriptResult("c2", [recallCall]),
      { ...scriptResult("c1"), nestedCalls: undefined },
      { ...scriptResult("c1", [recallCall]), details: { calls: [detail, { name: "models.classify" }] } },
    ]) {
      const messages = [scriptCall("c1", recallCode), result];
      expect(search(messages)).toHaveLength(1);
      expect(search(messages, "saved")).toHaveLength(1);
    }
    expect(search([scriptCall("", recallCode), scriptResult("", [recallCall])])).toHaveLength(1);
  });

  it("keeps both entries when a supposedly complete record is malformed", () => {
    const result = scriptResult("c1", [recallCall]);
    for (const bad of [
      { ...result, nestedCalls: { calls: [recallCall] } },
      { ...result, nestedCalls: { complete: true, calls: "vcc_recall" } },
      scriptResult("c1", [{ name: "vcc_recall", status: "ok" }]),
      scriptResult("c1", [{ ...recallCall, id: undefined }]),
      scriptResult("c1", [{ ...recallCall, id: "other/1" }]),
      scriptResult("c1", [{ ...recallCall, arguments: undefined }]),
      scriptResult("c1", [{ ...recallCall, arguments: [] }]),
      scriptResult("c1", [{ ...recallCall, argumentsBytes: 90000 }]),
      scriptResult("c1", [recallCall, recallCall]),
      { ...result, details: { calls: [] } },
      { ...result, details: { calls: [{ ...detail, args: null }] } },
      { ...result, details: { calls: [{ ...detail, id: "other/1" }] } },
      { ...result, details: { calls: [{ ...detail, status: "error" }] } },
    ]) {
      const messages = [scriptCall("c1", recallCode), bad];
      expect(search(messages, "bluebird|saved").map(h => h.index)).toEqual([0, 1]);
    }
  });

  it("clips a script or a long command in a list and shows all of it when expanded", () => {
    const code = `${SCRIPT}\n${"// padding line\n".repeat(30)}text("done");`;
    const listed = renderMessage(scriptCall("c1", code), 1).summary;
    expect(listed).toBe(`codemode(code=${code.slice(0, 300)}\u2026)\n`);
    expect(renderMessage(scriptCall("c1", code), 1, true).summary).toBe(`codemode(code=${code})\n`);

    const command = `echo ${"x".repeat(400)}`;
    const bash: any = { role: "assistant", content: [{ type: "toolCall", id: "b1", name: "bash", arguments: { command } }], timestamp: 0 };
    expect(renderMessage(bash, 1).summary).toBe(`bash(command=${command.slice(0, 300)}\u2026)\n`);
    expect(renderMessage(bash, 1, true).summary).toBe(`bash(command=${command})\n`);
  });

  it("lists the calls on the script's result, with the ones that failed", () => {
    expect(renderMessage(scriptResult("c1"), 2).summary).toBe(
      "[codemode] calls: read(path=src/a.ts), read(path=src/b.ts), bash(command=bun test tests/a.test.ts), write(path=notes/result.md)\n" +
      "Script completed in 1.2s\nsaved",
    );
    const failed = scriptResult("c1", [
      { id: "c1/1", name: "write", arguments: { path: "/etc/x" }, status: "error", error: "permission denied" },
      { id: "c1/2", name: "bash", argumentsBytes: 90000, status: "unfinished" },
    ], false);
    expect(renderMessage(failed, 2).summary).toStartWith(
      "[codemode] calls: write(path=/etc/x) [error: permission denied], bash() [unfinished] [record incomplete]\n",
    );
  });

  it("serves the script, its calls and a file it wrote through the recall tool", async () => {
    const messages = [
      userMsg("check a and b"), scriptCall("c1"), scriptResult("c1"),
      scriptCall("c2", recallCode), scriptResult("c2", [{ ...recallCall, id: "c2/1" }]),
    ];
    const dir = mkdtempSync(join(tmpdir(), "pi-vcc-nested-"));
    const file = join(dir, "session.jsonl");
    const ids = messages.map((_, i) => `m${i}`);
    writeFileSync(file, messages.map((message, i) => JSON.stringify({ type: "message", id: ids[i], message })).join("\n") + "\n");
    let tool: any;
    registerRecallTool({ registerTool: (t: any) => { tool = t; } } as any);
    const recall = async (params: Record<string, unknown>) =>
      (await tool.execute("tool-call", params, undefined, undefined, {
        sessionManager: {
          getSessionFile: () => file,
          getBranch: () => ids.map((id) => ({ id })),
          getEntries: () => ids.map((id) => ({ id })),
        },
      })).content[0].text as string;
    try {
      const expanded = await recall({ expand: [1] });
      expect(expanded).toContain(`#1 [assistant] codemode(code=${SCRIPT})`);
      expect(expanded).toContain("#2 [tool_result] [codemode] calls: read(path=src/a.ts)");

      const touched = await recall({ mode: "touched" });
      expect(touched).toContain("notes/result.md    #2 (write)");
      expect(touched).not.toContain("src/a.ts");

      expect(await recall({ query: "#2:result.md" })).toContain("3 pass");
      expect(await recall({ range: [3, 4] })).toContain("#3 [assistant] codemode");
      expect(await recall({ expand: [4] })).toContain("#4 [tool_result] [codemode] calls: vcc_recall");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
