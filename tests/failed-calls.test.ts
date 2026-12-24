import { succeededFileOps } from "../src/core/file-ops";
import { describe, it, expect } from "bun:test";
import { registerBeforeCompactHook } from "../src/hooks/before-compact";
import { compile } from "../src/core/summarize";
import { isolateConfig, userMsg } from "./fixtures";

isolateConfig();

const call = (id: string, name: string, args: Record<string, unknown>) => ({ type: "toolCall", id, name, arguments: args });
const bash = (id: string, command: string) => call(id, "bash", { command });
const calls = (...content: unknown[]): any => ({ role: "assistant", content, stopReason: "toolUse", timestamp: 0 });
const result = (toolCallId: string, toolName: string, text = "done", isError = false, extra = {}): any => ({
  role: "toolResult", toolCallId, toolName, content: [{ type: "text", text }], isError, timestamp: 0, ...extra,
});
const script = (id: string, nested: [name: string, args: Record<string, unknown>, status: string, error?: string][], text = "done", isError = false) => [
  calls(call(id, "codemode", { code: "run()" })),
  result(id, "codemode", text, isError, {
    nestedCalls: { calls: nested.map(([name, args, status, error], i) => ({ id: `${id}/${i}`, name, arguments: args, status, error })), complete: true },
  }),
];

const section = (summary: string, title: string): string[] =>
  summary.split(`[${title}]\n`)[1]?.split("\n\n")[0].split("\n").filter((l) => l.startsWith("- ")) ?? [];
const commitsOf = (...messages: any[]) => section(compile({ messages: [userMsg("commit it"), ...messages] }), "Commits");
const filesOf = (...messages: any[]) => section(compile({ messages: [userMsg("change it"), ...messages] }), "Files And Changes");

const COMMIT = 'git commit -m "add orders"';
const FAILED = "\n\nCommand exited with code 1";

describe("[Commits] reads each call's own result", () => {
  it("does not take a hash another call in the message printed", () => {
    expect(commitsOf(
      calls(bash("a", "git rev-parse --short HEAD"), bash("b", COMMIT)),
      result("a", "bash", "abc0123"), result("b", "bash", "[main def4567] add orders"),
    )).toEqual(["- def4567: add orders"]);
    // The commit printed nothing, so it has no hash.
    expect(commitsOf(
      calls(bash("a", "git commit -qm 'add orders'"), bash("b", "git rev-parse --short HEAD~1")),
      result("a", "bash", ""), result("b", "bash", "abc0123"),
    )).toEqual(["- add orders"]);
  });

  it("finds the commit's result behind other results, in any order", () => {
    expect(commitsOf(
      calls(bash("a", COMMIT), bash("b", "ls"), bash("c", "git status --short")),
      result("c", "bash", ""), result("b", "bash", "src"), result("a", "bash", "[main def4567] add orders"),
    )).toEqual(["- def4567: add orders"]);
  });

  it("pairs a reused id by message, and ids shared in a message in order", () => {
    expect(commitsOf(
      calls(bash("a", COMMIT)), calls(bash("a", "git rev-parse --short HEAD")), result("a", "bash", "abc0123"),
    )).toEqual(["- add orders"]);
    expect(commitsOf(
      calls(bash("a", "git rev-parse --short HEAD"), bash("a", COMMIT)),
      result("a", "bash", "abc0123"), result("a", "bash", "[main def4567] add orders"),
    )).toEqual(["- def4567: add orders"]);
  });
});

describe("[Commits] of a failed call", () => {
  const failed = (command: string, output: string) => commitsOf(calls(bash("a", command)), result("a", "bash", output + FAILED, true));

  it("leaves out a commit that was not made", () => {
    expect(failed(COMMIT, "nothing to commit, working tree clean")).toEqual([]);
    expect(failed(`git log --oneline -1; ${COMMIT}`, "abc0123 set up the project\nnothing to commit")).toEqual([]);
    expect(failed(`git rev-parse --short HEAD; ${COMMIT}`, "abc0123\nnothing to commit")).toEqual([]);
  });

  it("keeps a commit made before a later command failed", () => {
    for (const branch of ["main", "main (root-commit)", "detached HEAD"]) {
      expect(failed(`${COMMIT} && git push`, `[${branch} def4567] add orders\nerror: failed to push some refs`)).toEqual(["- def4567: add orders"]);
    }
    expect(failed("git commit -qm 'add orders' && git log --oneline -1 && git push", "def4567 (HEAD -> main) add orders")).toEqual(["- def4567: add orders"]);
    expect(failed(`${COMMIT} && git push`, "ok ✓ def4567 add orders")).toEqual(["- def4567: add orders"]);
  });

  it("keeps a commit whose subject the output marks as cut, unless too little of it is left", () => {
    const long = "git commit -qm 'add orders and invoices to the monthly CSV export' && git log --oneline -1 && git push";
    expect(failed(long, "def4567 add orders and invoices to the monthly CSV...")).toEqual(["- def4567: add orders and invoices to the monthly CSV export"]);
    expect(failed(long, "abc1234 add orders...")).toEqual([]);
  });

  it("keeps only the commits the output names, one per line", () => {
    const both = "git commit -m 'add orders' && git commit -m 'add' && git push";
    expect(failed(both, "[main def4567] add orders\n[main 0123abc] add")).toEqual(["- def4567: add orders", "- 0123abc: add"]);
    expect(failed(both, "[main def4567] add orders\nnothing to commit")).toEqual(["- def4567: add orders"]);
  });

  it("recognizes a subject wrapped over lines, which git prints as one", () => {
    expect(failed("git commit -m 'add orders\nand invoices' && git push", "[main def4567] add orders and invoices")).toEqual(["- def4567: add orders"]);
    expect(failed("git log --oneline -1; git commit -m 'add\ninvoices'", "abc0123 add orders\nnothing to commit")).toEqual([]);
    expect(failed("git log --oneline -1; git commit -m 'add\ninvoices'", "abc0123 add\nnothing to commit")).toEqual([]);
    expect(failed("git commit -qm 'add\norders' && git log --oneline -1 && git push", "def4567 add orders")).toEqual(["- def4567: add"]);
    expect(failed("git commit -m 'commit\norders' && git push", "[main def4567] commit orders")).toEqual(["- def4567: commit"]);
    expect(failed("git commit -m \"$(cat <<'EOF'\nadd\norders\n\nbody\nEOF\n)\" && git push", "[main def4567] add orders")).toEqual(["- def4567: add"]);
  });

  it("does not give a wrapped subject the line of another commit that starts alike", () => {
    expect(failed("git commit -m 'add\norders'; git commit -m 'add invoices' && git push", "nothing to commit\n[main def4567] add invoices"))
      .toEqual(["- def4567: add invoices"]);
  });

  it("reads a branch name with a bracket and a subject that starts with a parenthesis", () => {
    expect(failed(`${COMMIT} && git push`, "[bug]fix def4567] add orders")).toEqual(["- def4567: add orders"]);
    expect(failed("git commit -qm '(cli) add' && git log --oneline -1 && git push", "def4567 (cli) add")).toEqual(["- def4567: (cli) add"]);
    expect(failed("git commit -m 'add'; git commit -m '(cli) add' && git push", "nothing to commit\n[main def4567] (cli) add")).toEqual(["- def4567: (cli) add"]);
  });

  it("reads a graph log, a shell escape and an indented subject line", () => {
    expect(failed(`${COMMIT} -q && git log --graph --oneline -1 && git push`, "* def4567 add orders")).toEqual(["- def4567: add orders"]);
    expect(failed('git commit -m "fix \\$PATH" && git push', "[main def4567] fix $PATH")).toEqual(["- def4567: fix \\$PATH"]);
    expect(failed("git commit -m 'add\n  orders' && git push", "[main def4567] add   orders")).toEqual(["- def4567: add"]);
  });

  it("goes by a nested call's own status, not the script's", () => {
    expect(commitsOf(...script("s", [["bash", { command: COMMIT }, "error"]], "caught: nothing to commit"))).toEqual([]);
    expect(commitsOf(...script("s", [["bash", { command: COMMIT }, "ok"]], "TypeError", true))).toEqual(["- add orders"]);
  });

  it("reads what a failed nested call printed from its own record", () => {
    expect(commitsOf(...script("s", [["bash", { command: `${COMMIT} && git push` }, "error", "[main def4567] add orders\npush failed"]])))
      .toEqual(["- def4567: add orders"]);
    expect(commitsOf(...script("s", [["bash", { command: COMMIT }, "error", "nothing to commit"], ["bash", { command: "git log" }, "ok"]], "abc0123 add orders")))
      .toEqual([]);
  });

  it("takes a nested commit's hash from the script's output only when a line names it", () => {
    const nested: [string, Record<string, unknown>, string][] = [["bash", { command: COMMIT }, "ok"], ["bash", { command: "git rev-parse --short HEAD~1" }, "ok"]];
    expect(commitsOf(...script("s", nested, "abc0123"))).toEqual(["- add orders"]);
    // With no other call, the output can only be the commit's.
    expect(commitsOf(...script("s", nested.slice(0, 1), "def4567"))).toEqual(["- def4567: add orders"]);
    expect(commitsOf(...script("s", nested, "abc0123\n[main def4567] add orders"))).toEqual(["- def4567: add orders"]);
    const json = JSON.stringify([{ output: "[main def4567] add orders\n 1 file changed\n", exit_code: 0 }, { output: "abc0123\n" }]);
    expect(commitsOf(...script("s", nested, `Output:\n${json}`))).toEqual(["- def4567: add orders"]);
    expect(commitsOf(...script("s", nested, `+ s += '"'\n${json}`))).toEqual(["- def4567: add orders"]);
    expect(commitsOf(...script("s", nested, "commit: [main def4567] add orders"))).toEqual(["- def4567: add orders"]);
    expect(commitsOf(...script("s", nested, 'eeebbbb docs: quote "abc1234 add orders"'))).toEqual(["- add orders"]);
  });

  it("gives each commit of a script its own line of the output", () => {
    expect(commitsOf(...script("s", [["bash", { command: COMMIT }, "unfinished"]], "cancelled", true))).toEqual([]);
    const commits = (...subjects: string[]) => subjects.map((s): [string, Record<string, unknown>, string] => ["bash", { command: `git commit -m '${s}'` }, "ok"]);
    expect(commitsOf(...script("s", commits("(cli) add", "add"), "[main abc1234] (cli) add\n[main def5678] add"))).toEqual(["- abc1234: (cli) add", "- def5678: add"]);
    expect(commitsOf(...script("s", commits("add", "add"), "[main abc1234] add\n[main def5678] add"))).toEqual(["- abc1234: add", "- def5678: add"]);
  });
});

describe("[Files And Changes] of failed calls", () => {
  it("leaves out files that only failed calls touched", () => {
    for (const name of ["edit", "write", "read"]) {
      expect(filesOf(calls(call("a", name, { path: "/app/x.ts" })), result("a", name, "failed", true))).toEqual([]);
    }
    expect(filesOf({ ...calls(call("a", "edit", { path: "/app/x.ts" })), stopReason: "aborted" })).toEqual([]);
  });

  it("lists a file once a retry succeeds", () => {
    expect(filesOf(
      calls(call("a", "edit", { path: "/app/x.ts" })), result("a", "edit", "failed", true),
      calls(call("b", "edit", { path: "/app/x.ts" })), result("b", "edit"),
    )).toEqual(["- Modified: /app/x.ts"]);
  });

  it("goes by a nested call's own status, not the script's", () => {
    expect(filesOf(...script("s", [["edit", { path: "/app/ok.ts" }, "ok"], ["edit", { path: "/app/no.ts" }, "error"]], "boom", true)))
      .toEqual(["- Modified: /app/ok.ts"]);
  });
});

describe("[Files And Changes] with the paths Pi collects from every call", () => {
  /** Runs the compaction hook over `messages`; the last user turn, with the calls in `kept`, is not summarized. */
  const compactFiles = (messages: any[], { read = [], written = [], edited = [] }: Record<string, string[]>, kept: any[] = []) => {
    let handler: any;
    registerBeforeCompactHook({ on: (name: string, h: any) => { if (name === "session_before_compact") handler = h; } } as any);
    const reply = calls({ type: "text", text: "ok" });
    const branchEntries = [userMsg("change it"), ...messages, reply, userMsg("next"), ...kept, reply]
      .map((message, i) => ({ type: "message", id: `m${i}`, parentId: i ? `m${i - 1}` : null, message }));
    const out = handler({
      type: "session_before_compact", customInstructions: undefined, branchEntries,
      preparation: { tokensBefore: 1000, fileOps: { read: new Set(read), written: new Set(written), edited: new Set(edited) } },
      signal: new AbortController().signal,
    }, { hasUI: false, ui: { notify() {} } });
    return section(out.compaction.summary, "Files And Changes");
  };
  const path = "/app/x.ts";
  const edit = (id: string, isError: boolean) => [calls(call(id, "edit", { path })), result(id, "edit", "", isError)];

  it("leaves out a path that only failed calls name", () => {
    expect(compactFiles(edit("a", true), { edited: [path] })).toEqual([]);
    expect(compactFiles(script("s", [["edit", { path }, "error"]]), { edited: [path] })).toEqual([]);
  });

  it("keeps a file another call changed, or only read", () => {
    const write = [calls(call("w", "write", { path })), result("w", "write")];
    expect(compactFiles([...write, ...edit("a", true)], { written: [path], edited: [path] })[0]).toStartWith("- Modified: ");
    const read = [calls(call("r", "read", { path })), result("r", "read")];
    expect(compactFiles([...read, ...edit("a", true)], { read: [path], edited: [path] })).toEqual([`- Read: ${path}`]);
  });

  it("counts a success outside the summarized messages", () => {
    const write = [calls(call("w", "write", { path })), result("w", "write")];
    const read = [calls(call("r", "read", { path })), result("r", "read", "no such file", true)];
    expect(compactFiles(edit("a", true), { edited: [path] }, write)).toEqual([`- Modified: ${path}`]);
    expect(compactFiles(read, { read: [path] }, write)).toEqual([`- Modified: ${path}`]);
    expect(compactFiles(edit("a", true), { edited: [path] }, [calls(call("r", "read", { path })), result("r", "read")])).toEqual([`- Read: ${path}`]);
  });

  it("lists a file as read when Pi carried it over only as modified and every change failed", () => {
    const read = [calls(call("r", "read", { path })), result("r", "read")];
    expect(compactFiles([...read, ...edit("a", true)], { edited: [path] })).toEqual([`- Read: ${path}`]);
  });

  it("keeps a path no call in the branch accounts for, such as one from an earlier compaction", () => {
    expect(compactFiles([], { edited: [path] })).toEqual([`- Modified: ${path}`]);
  });
});

describe("which output line is a commit's", () => {
  const bash = (command: string, output: string, isError = false) =>
    commitsOf(calls(call("a", "bash", { command })), result("a", "bash", output, isError));

  it("does not take a longer subject for a commit that failed", () => {
    for (const older of ['abc1234 add "typo"', "abc1234 (cli) add"]) {
      expect(bash("git log -1 --oneline; git commit -m 'add'", `${older}\nnothing to commit`, true)).toEqual([]);
    }
    expect(bash("git commit -m 'add'; git commit -m 'add \"orders\"' && git push", 'nothing to commit\n[main def4567] add "orders"\nfailed to push', true))
      .toEqual(['- def4567: add "orders"']);
  });

  it("takes the commit's own line over a log of older commits", () => {
    for (const older of ["add", "add orders"]) {
      expect(bash(`git log -1 --oneline; ${COMMIT}`, `abc1234 ${older}\n[main def4567] add orders`)).toEqual(["- def4567: add orders"]);
    }
    expect(bash("git log -1 --oneline; git commit -qm 'add orders'", "abc1234 add")).toEqual(["- add orders"]);
  });

  it("takes a pushed range, not one a merge, diff or fetch printed", () => {
    const quiet = (output: string) => bash("git commit -qm 'add orders' && git push", output);
    for (const other of ["Updating 9ad3ffb..16054d1\nFast-forward", "index c190e8c..b3e5d98 100644", "   9ad3ffb..16054d1  main       -> origin/main"]) {
      expect(quiet(`${other}\n   9ad3ffb..ee70492  feat/x -> feat/x`)).toEqual(["- ee70492: add orders"]);
      expect(quiet(other)).toEqual(["- add orders"]);
    }
    expect(quiet(" + 9ad3ffb...ee70492 topic -> topic (forced update)")).toEqual(["- ee70492: add orders"]);
  });

  it("skips a local branch's name when the command asks for refs", () => {
    expect(bash("git commit -qm 'add orders' && git log -1 --oneline --decorate feature/orders && git push", "def4567 (feature/orders) add orders\nfailed to push", true))
      .toEqual(["- def4567: add orders"]);
  });

  it("reads the short hash next to a full one, and a log cut by head", () => {
    expect(bash("git commit -qm 'add orders' && git log -1 --format='%H %s' && git log -1 --oneline", "ee70492496099293e7a4dd0324cac613907cd028 add orders\nee70492 add orders"))
      .toEqual(["- ee70492: add orders"]);
    expect(bash("git commit -qm 'add orders' && git log -1 --oneline | head -c 11", "ee70492 add")).toEqual(["- ee70492: add orders"]);
  });

  it("takes no other hash when the commit's own line shows one it cannot use", () => {
    expect(bash("git rev-parse --short HEAD; git commit -qm 'add orders'; git log -1 --format='%H %s'", "abc1234\nee70492496099293e7a4dd0324cac613907cd028 add orders"))
      .toEqual(["- add orders"]);
  });

  it("reads each commit's hash from JSON the script printed", () => {
    const commit = (subject: string): [string, Record<string, unknown>, string] => ["bash", { command: `git commit -qm '${subject}' && git log -1 --oneline` }, "ok"];
    const printed = ["abc1234 add orders", "def4567 add invoices"];
    for (const text of [JSON.stringify(printed), JSON.stringify(printed, null, 2)]) {
      expect(commitsOf(...script("s", [commit("add orders"), commit("add invoices")], text))).toEqual(["- abc1234: add orders", "- def4567: add invoices"]);
    }
  });

  it("reads the log line after a quiet commit", () => {
    expect(bash("git commit -qm '(cli) add' && git log -1 --oneline", "def4567 (cli) add")).toEqual(["- def4567: (cli) add"]);
    expect(bash("git commit -qm 'add\norders' && git log -1 --oneline", "def4567 add orders")).toEqual(["- def4567: add"]);
    expect(bash("git commit -qm 'add orders' && git log -1 --oneline | cut -c1-11", "def4567 add")).toEqual(["- def4567: add orders"]);
  });
});

it("leaves out files only unfinished calls of a script name", () => {
  const messages = [userMsg("change it"), ...script("s", [["edit", { path: "/app/x.ts" }, "unfinished"]], "cancelled", true)];
  const fileOps = { read: new Set<string>(), written: new Set<string>(), edited: new Set(["/app/x.ts"]) };
  expect(succeededFileOps(fileOps, messages)).toEqual({ readFiles: [], modifiedFiles: [] });
});
