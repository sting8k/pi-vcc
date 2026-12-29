import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { openRecallView, runRecall } from "../src/core/recall-run";
import { parseToolRequest } from "../src/core/recall-request";
import { loadGlobalIndexById } from "../src/core/global-indices";

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "vcc-large-")); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function session(rows: string[], ids: string[]) {
  const file = join(dir, "test.jsonl");
  writeFileSync(file, rows.join("\n"));
  const view = openRecallView(file, "lineage", { getBranch: () => ids.map((id) => ({ id })) });
  const recall = (params: Parameters<typeof parseToolRequest>[0]) =>
    runRecall(parseToolRequest(params), view, { nextPage: () => "", outOfRange: () => "" });
  return { recall, file };
}

const message = (id: string, role: string, content: unknown) => JSON.stringify({
  id, type: "message", message: { role, content },
});

describe("recall across large JSON strings", () => {
  it("finds a split term, retains its context and counts the lines below it", () => {
    const text = "x".repeat(131368) + "jointneedle\nline2\nline3\n" + "continued\n".repeat(70000);
    const { recall } = session([message("a", "user", text)], ["a"]);
    const expected = `#0 [user] …${"x".repeat(289)}jointneedle\nline2\nline3\n...(70001 lines below)`;
    for (const query of ["jointneedle", "jointn.edle", "jointn.edle.*", "jointneedle absent?"]) {
      expect(recall({ query })).toContain(expected);
    }
    expect(recall({ query: "continued" })).toContain("line2\nline3\ncontinued\ncontinued\ncontinued");
  });

  it("centers on the earliest term even if a later term finishes in the previous chunk", () => {
    const prefix = "0123456789".repeat(13136) + "-----!";
    const text = prefix + "foobarbaz" + "abcdefghij".repeat(60000);
    const { recall } = session([message("a", "user", text)], ["a"]);
    const expected = text.slice(prefix.length - 150, prefix.length + 150);
    expect(recall({ query: "foobarbaz bar" })).toContain(`…${expected}…`);
  });

  it("keeps a BM25 tie when only the longer term crosses the preview boundary", () => {
    // The two occurrences of "aba" overlap, so only the first counts.
    const row = (id: string, at: number) =>
      message(id, "user", "!".repeat(at) + "ababaneedle" + "!".repeat(530000 - at));
    const { recall } = session([row("a", 100), row("b", 298), row("c", 500)], ["a", "b", "c"]);
    for (const query of ["aba ababaneedle", "aba ababaneedl."]) {
      expect(recall({ query }).match(/#\d+ \[user\]/g)).toEqual(["#0 [user]", "#1 [user]", "#2 [user]"]);
    }
  });

  it("discards only encoded runs, even when they span multiple chunks", () => {
    const encoded = "AZ01az".repeat(100000);
    const clear = "Q".repeat(530000) + "longidentifier";
    const { recall } = session([message("a", "user", `left ${encoded} right\n${clear}`)], ["a"]);
    expect(recall({ query: "AZ01az" })).toContain("No matches");
    expect(recall({ query: "longidentifier" })).toContain("left … right\n…");
    expect(recall({ query: "longidentifier" })).toEndWith("longidentifier");
  });

  it("counts the original UTF-8 bytes and follows escapes at a chunk boundary", () => {
    const text = "€" + "a".repeat(2041) + '😀"\\\n' + "✓".repeat(200000) + " endmarker";
    const row = message("a", "user", text).replace("😀", "\\ud83d\\ude00");
    const { recall } = session([row], ["a"]);
    expect(recall({ query: "endmarker" })).toEndWith("endmarker");
    const output = recall({ expand: [0] });
    expect(output).toContain(`of ${Buffer.byteLength(`Expanded #0:\n\n#0 [user] ${text}`)} bytes`);
    expect(output).toContain('😀"\\\n✓');
    expect(output).not.toContain("�");
  });

  it("uses the original argument and paired-output budgets past a short preview", () => {
    const command = "-".repeat(900) + "hiddeninside" + "-".repeat(620000) + "pastbudget";
    const call = { type: "toolCall", id: "t", name: "bash", arguments: { command } };
    const result = "-".repeat(3000) + "insidepair" + "-".repeat(600000);
    const { recall } = session([
      message("large", "assistant", [call]),
      message("small", "assistant", [{ ...call, arguments: { command: "run" } }]),
      JSON.stringify({ type: "message", id: "result", message: {
        role: "toolResult", toolName: "bash", toolCallId: "t", content: result,
      } }),
    ], ["large", "small", "result"]);
    expect(recall({ query: "hiddeninside" })).toContain("#0 [assistant]");
    expect(recall({ query: "pastbudget" })).toContain("No matches");
    const paired = recall({ expand: [1] });
    expect(paired).toContain("insidepair");
    expect(paired).toContain(`clipped at 4000 of ${result.length + "[bash] ".length} chars`);
  });

  it("reads a late drill-down window and the file list without dropping the tool call", () => {
    const content = "abc\n".repeat(160000) + "last line";
    const call = { type: "toolCall", name: "write", id: "write", arguments: { path: "out.txt", content } };
    const { recall } = session([message("a", "assistant", [call])], ["a"]);
    expect(recall({ query: "#0:out.txt:159999:2" })).toBe(
      "File: out.txt\nTool: write\nLines 160000-160001 (of 160001):\n\nabc\nlast line\n\n(End of file)",
    );
    expect(recall({ query: "#0:file:full" })).toContain(`of ${Buffer.byteLength(`File: out.txt\nTool: write\n\n${content}`)} bytes`);
    expect(recall({ mode: "touched" })).toContain("out.txt    #0 (write)");
    expect(recall({ query: "last line" })).toContain("No matches");
  });

  it("rejects an invalid escape past the preview, not a valid record with a large image", () => {
    const data = "A".repeat(600000);
    const invalid = message("bad", "user", data + "INVALID").replace("INVALID", "\\q");
    const image = message("image", "user", [{ type: "image", data }, { type: "text", text: "afterimage" }]);
    const blank = JSON.stringify({ type: "custom_message", id: "ext", parentId: "image", content: " ".repeat(600000) });
    const { recall, file } = session([invalid, image, blank, message("b", "user", "base")], ["image", "ext", "b"]);
    expect(recall({ range: [0, 1] })).toBe("Range #0..#1 (2 messages):\n\n#0 [user] afterimage\n\n#1 [user] base");
    expect(loadGlobalIndexById(file)?.get("b")).toBe(1);
  });

  it("pairs a call on the active path even when an expanded sibling interrupts it in file order", () => {
    const call = (id: string) => message(id, "assistant", [{type: "toolCall", name: "bash", id, arguments: { command: id }}]);
    const result = (id: string) => JSON.stringify({ type: "message", id: `${id}res`, message: {
      role: "toolResult", toolName: "bash", toolCallId: id, content: id + " result",
    } });
    const { recall } = session([call("a"), call("b"), result("b"), result("a")], ["a", "ares"]);
    const text = recall({ expand: [0, 1] });
    expect(text).toContain("#3 [tool_result] [bash] a result\n\n#1");
    expect(text).toEndWith("#2 [tool_result] [bash] b result");
  });
});
