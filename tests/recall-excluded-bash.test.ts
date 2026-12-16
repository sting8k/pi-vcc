import { describe, it, expect } from "bun:test";
import { mkdtempSync, writeFileSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { registerRecallTool } from "../src/tools/recall";
import { isolateConfig } from "./fixtures";

isolateConfig();

const bash = (id: string, output: string, excludeFromContext: boolean) => ({
  type: "message",
  id,
  message: { role: "bashExecution", command: `echo ${output}`, output, exitCode: 0, cancelled: false, truncated: false, excludeFromContext, timestamp: 1 },
});

const entries = [
  { type: "message", id: "m0", message: { role: "user", content: "hello" } },
  { type: "message", id: "m1", message: { role: "assistant", content: [{ type: "text", text: "hi" }] } },
  bash("m2", "hidden-output", true),
  bash("m3", "visible-output", false),
  { type: "message", id: "m4", message: { role: "assistant", content: [{ type: "text", text: "after" }] } },
  { type: "message", id: "m5", message: { role: "user", content: "next" } },
  { type: "message", id: "m6", message: { role: "assistant", content: [{ type: "text", text: "checking" }] } },
];

const register = () => {
  let tool: any;
  registerRecallTool({ registerTool: (t: any) => { tool = t; } } as any);
  return tool;
};

describe("vcc_recall and !! commands", () => {
  it("keeps !! command output out of every action, as Pi keeps it out of the model context", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-vcc-recall-excluded-bash-"));
    const file = join(dir, "session.jsonl");
    try {
      writeFileSync(file, entries.map((e) => JSON.stringify(e)).join("\n") + "\n", "utf8");
      const tool = register();
      const ids = entries.map((e) => ({ id: e.id }));
      const recall = async (params: Record<string, unknown>) =>
        (await tool.execute("tool-call", params, undefined, undefined, {
          sessionManager: { getSessionFile: () => file, getBranch: () => ids, getEntries: () => ids },
        })).content[0].text as string;

      for (const params of [{ query: "hidden-output" }, { query: "hidden-output", scope: "all" }, { range: [0, 10] }, { expand: [2] }, {}]) {
        const text = await recall(params);
        expect(text).not.toContain("echo hidden-output");
        expect(text).not.toMatch(/#2\b/);
      }
      expect(await recall({ query: "visible-output" })).toMatch(/#3[\s\S]*visible-output/);
      expect(await recall({ range: [0, 10] })).toMatch(/#4[\s\S]*after/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
