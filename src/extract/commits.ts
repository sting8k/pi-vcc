import type { NormalizedBlock } from "../types";
import { inHeredocData } from "../core/brief";
import { withNestedCalls } from "../core/nested-calls";

interface CommitInfo {
  hash?: string;
  message: string;
}

const COMMIT_MSG_RE = /git\s+commit[^\n]*?\s-[A-Za-z]*m\s+(?:"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)'|\$?'((?:[^'\\]|\\.)*)')/g;
// `-F -` / `--file=-` reads the message from stdin; the heredoc feeding it sits on the same command.
// A file path after -F cannot be read from the transcript, so it is not matched.
const STDIN_HEREDOC_COMMIT_RE =
  /git\s+commit[^\n]*?(?:\s-[A-Za-z]*F|\s--file)(?:\s+|=)-(?=\s)[^\n]*?<<-?\s*(?:'([^']+)'|"([^"]+)"|([A-Za-z_]\w*))[^\n]*(?:\r?\n|\\n)/;
const cleanMessage = (msg: string): string =>
  msg.replace(/\\"/g, '"').replace(/\\'/g, "'").trim();

const linesOf = (text: string): string[] => text.split(/\\n|\n/);

const firstLineOf = (text: string): string => {
  const line = linesOf(text)[0] ?? "";
  return line.trim();
};

// COMMIT_MSG_RE only yields the `$(cat <<...` opener (truncated at the inner quote for <<"DELIM"), so heredoc -m is re-read from the raw command.
const HEREDOC_COMMIT_CMD_RE =
  /^git\s+commit[^\n"'&;|]*?\s-[A-Za-z]*m\s+"\$\(cat\s+<<-?\s*(?:'([^']+)'|"([^"]+)"|([A-Za-z_]\w*))(?:\r?\n|\\n)/;

const firstHeredocBodyLine = (rest: string, delim: string): string => {
  for (const line of linesOf(rest)) {
    const trimmed = line.replace(/^\t+/, "").trim();
    if (trimmed === delim) break;
    if (trimmed) return trimmed;
  }
  return "";
};

const subjectFromHeredocCmd = (cmd: string): string | null => {
  const m = cmd.match(HEREDOC_COMMIT_CMD_RE);
  if (!m) return null;
  const delim = m[1] ?? m[2] ?? m[3] ?? "";
  return cleanMessage(firstHeredocBodyLine(cmd.slice(m.index! + m[0].length), delim));
};

const subjectFromStdinHeredoc = (cmd: string): string | null => {
  const m = cmd.match(STDIN_HEREDOC_COMMIT_RE);
  if (!m) return null;
  const delim = m[1] ?? m[2] ?? m[3] ?? "";
  return cleanMessage(firstHeredocBodyLine(cmd.slice(m.index! + m[0].length), delim));
};

// A later `git commit` starts a new commit only at a command boundary, so prose in a message that says "git commit" does not split it.
const COMMIT_START_RE = /\bgit\s+commit\b/g;
const commitSegments = (cmd: string): string[] => {
  const starts: number[] = [];
  // A `git commit` written in a heredoc body is text, not a command that ran.
  const isData = inHeredocData(cmd);
  for (const m of cmd.matchAll(COMMIT_START_RE)) {
    if (isData(m.index!)) continue;
    if (starts.length === 0 || /(?:^|[;&|(\n])\s*$/.test(cmd.slice(0, m.index))) starts.push(m.index!);
  }
  return starts.map((at, k) => cmd.slice(at, starts[k + 1]));
};

/** Subject of the one `git commit ...` in `seg`, or "" when it cannot be read. */
const subjectOf = (seg: string): string => {
  // A `-m` in the body of this commit's own heredoc is message text, not its flag.
  const isData = inHeredocData(seg);
  const m = [...seg.matchAll(COMMIT_MSG_RE)].find((x) => !isData(x.index!));
  if (!m) return subjectFromStdinHeredoc(seg) ?? "";
  // First -m is `"$(cat <<DELIM ...`: COMMIT_MSG_RE only sees `$(cat <<...`, so read the heredoc body.
  const heredoc = m[1] !== undefined && /^\$\(cat\s+<</.test(m[1])
    ? subjectFromHeredocCmd(seg.slice(m.index!))
    : null;
  const message = heredoc ?? firstLineOf(cleanMessage(m[1] ?? m[2] ?? m[3] ?? ""));
  return heredoc === null && /^\$\(cat\s+<</.test(message) ? "" : message;
};

// `[branch <hash>] <subject>` (git commit), `<hash> [(refs)] <subject>` (git log --oneline) or `ok ✓ <hash> <subject>` (rtk).
const HASH_SUBJECT_LINE_RE = /(?:\[\S+\s+([0-9a-f]{7,12})\]|^\s*(?:ok\s+(?:✓\s+)?)?([0-9a-f]{7,12})(?:\s+\([^)]*\))?)\s+(.*)/;

/**
 * Hash from an output line that names the commit's subject. With `cutShort`
 * the line may hold only the start of the subject (`| cut -c`, a width limit).
 */
const hashForSubject = (results: string[], message: string, cutShort = false): string | undefined => {
  for (const text of results) {
    for (const line of text.split("\n")) {
      const m = line.match(HASH_SUBJECT_LINE_RE);
      if (!m) continue;
      const shown = m[3].trim();
      if (shown === message) return m[1] ?? m[2];
      const start = shown.replace(/(?:\.\.\.|…)$/, "").trimEnd();
      if (cutShort && start && message.startsWith(start)) return m[1] ?? m[2];
    }
  }
  return undefined;
};

// git commit's own line: `[main <hash>]`, `[main (root-commit) <hash>]`, `[detached HEAD <hash>]`.
const BRACKET_HASH_RE = /\[(?:detached HEAD|\S+)(?: \(root-commit\))? ([0-9a-f]{7,12})\]/;
const HASH_RANGE_RE = /\b([0-9a-f]{7,12})\.\.([0-9a-f]{7,12})\b/;
// A line that is only a hash (`git rev-parse --short HEAD`), or rtk's `ok <hash>`.
const BARE_HASH_LINE_RE = /^\s*(?:ok\s+)?([0-9a-f]{7,12})\s*$/m;

/**
 * Hash of a lone commit, from the next tool results. Only output that ties a
 * hash to the commit counts: a hex run elsewhere (a file name, an id, a
 * number) is not taken, and the commit stays without a hash.
 */
const hashFromResults = (results: string[], message: string): string | undefined => {
  for (const text of results) {
    const hash = hashForSubject([text], message, true)
      ?? text.match(BRACKET_HASH_RE)?.[1]
      ?? text.match(HASH_RANGE_RE)?.[2]
      ?? text.match(BARE_HASH_LINE_RE)?.[1];
    if (hash) return hash;
  }
  return undefined;
};

/**
 * Extract git commits from bash tool calls (`git commit -m "..."`) and pair
 * with hash from the immediately following tool_result.
 */
export const extractCommits = (input: NormalizedBlock[]): CommitInfo[] => {
  const commits: CommitInfo[] = [];
  // A commit made from a script (a nested bash call) counts too. Its own
  // output is not recorded; the hash is found only if the script printed it.
  const blocks = withNestedCalls(input);

  for (let i = 0; i < blocks.length; i++) {
    const b = blocks[i];
    if (b.kind !== "tool_call" || b.name !== "bash") continue;
    const cmd = typeof b.args.command === "string" ? b.args.command : "";
    const segments = commitSegments(cmd);
    if (segments.length === 0) continue;

    const results: string[] = [];
    for (let j = i + 1; j < Math.min(blocks.length, i + 3); j++) {
      const r = blocks[j];
      if (r.kind === "tool_result") results.push(r.text);
    }

    for (const seg of segments) {
      const message = subjectOf(seg);
      if (!message) continue;
      // With several commits one output cannot be split reliably, so a hash is taken only when its line names this subject.
      const hash = segments.length === 1 ? hashFromResults(results, message) : hashForSubject(results, message);

      // One entry per commit: the same message seen hashless (`-q` prints no hash) and hashed is one commit, keep the hashed.
      const dup = commits.find((c) => c.message === message && (!c.hash || !hash || c.hash === hash));
      if (!dup) commits.push({ hash, message });
      else if (hash && !dup.hash) dup.hash = hash;
    }
  }

  return commits;
};

export const formatCommits = (commits: CommitInfo[], limit = 8): string[] => {
  const lines: string[] = [];
  const items = commits.slice(-limit); // keep most recent
  for (const c of items) {
    const prefix = c.hash ? `${c.hash}: ` : "";
    lines.push(`${prefix}${c.message}`);
  }
  return lines;
};
