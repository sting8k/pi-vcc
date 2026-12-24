import type { SessionBeforeCompactEvent, SessionMessageEntry } from "@earendil-works/pi-coding-agent";
import type { FileOps } from "../types";
import { nestedCallsOf } from "./nested-calls";
import { outcomesByCall } from "./tool-results";

type AgentMessage = SessionMessageEntry["message"];
type PiFileOps = SessionBeforeCompactEvent["preparation"]["fileOps"];

// Pi carries the files an earlier compaction listed as modified over as
// edited, also those that were written, so writes and edits count as one kind.
const KINDS = new Map([["read", "read"], ["write", "modified"], ["edit", "modified"]]);

/**
 * Pi's file lists, corrected by how the calls in the whole `branch` ended. Pi
 * collects the path of every read, write and edit call, whatever its result. A
 * path stays unless calls for it failed and none succeeded. One that goes from
 * a list moves to the other when a call of that kind succeeded: Pi leaves a
 * modified file out of the read list it carries over from an earlier
 * compaction, and a file read before it existed can be written after Pi's cut.
 */
export const succeededFileOps = (fileOps: PiFileOps, branch: AgentMessage[]): FileOps => {
  const failed = new Set<string>();
  const succeeded = new Set<string>();
  const keyOf = (kind: string, path: string) => `${kind}:${path}`;
  const note = (into: Set<string>, name: string, args: Record<string, unknown> | undefined) => {
    const kind = KINDS.get(name);
    if (kind && typeof args?.path === "string") into.add(keyOf(kind, args.path));
  };

  const outcomes = outcomesByCall(branch);
  for (const msg of branch) {
    if (msg.role === "assistant" && Array.isArray(msg.content)) {
      for (const part of msg.content) {
        const outcome = part.type === "toolCall" ? outcomes.get(part) : undefined;
        if (part.type === "toolCall" && outcome) note(outcome.isError ? failed : succeeded, part.name, part.arguments);
      }
    }
    for (const n of nestedCallsOf(msg)) {
      note(n.status ? failed : succeeded, n.name, n.args);
    }
  }

  const goes = (kind: string, p: string) => failed.has(keyOf(kind, p)) && !succeeded.has(keyOf(kind, p));
  const read = [...fileOps.read];
  const modified = [...fileOps.written, ...fileOps.edited];
  return {
    readFiles: [
      ...read.filter((p) => !goes("read", p)),
      ...modified.filter((p) => goes("modified", p) && succeeded.has(keyOf("read", p))),
    ],
    modifiedFiles: [
      ...modified.filter((p) => !goes("modified", p)),
      ...read.filter((p) => goes("read", p) && succeeded.has(keyOf("modified", p))),
    ],
  };
};
