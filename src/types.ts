import type { Message } from "@earendil-works/pi-ai";

export type CompactionReason = "manual" | "threshold" | "overflow";

export interface FileOps {
  readFiles?: string[];
  modifiedFiles?: string[];
  createdFiles?: string[];
}

/** A tool call another tool made while it ran (a codemode script's `tools.*` call), from Pi's `nestedCalls` record. */
export interface NestedCall {
  name: string;
  /** `{}` when Pi left the arguments out of the record (over its size limit). */
  args: Record<string, unknown>;
  /** Set only when the call did not succeed. */
  status?: "error" | "unfinished";
  error?: string;
}

export type NormalizedBlock =
  // `injected`: the text came from an extension custom_message, not from the
  // user. It renders in the brief but is not read into [User Messages].
  | { kind: "user"; text: string; sourceIndex?: number; injected?: boolean }
  | { kind: "assistant"; text: string; sourceIndex?: number }
  // `nested`: the calls this call made itself, read from its result message.
  | { kind: "tool_call"; name: string; args: Record<string, unknown>; sourceIndex?: number; nested?: NestedCall[] }
  | { kind: "tool_result"; name: string; text: string; sourceIndex?: number }
  | { kind: "bash"; command: string; output: string; exitCode: number | undefined; sourceIndex?: number };
