import type { NestedCall, NormalizedBlock } from "../types";
import { sanitize } from "./sanitize";

/**
 * Tool calls a tool made while it ran, such as the calls of a codemode
 * script. Pi records them as `nestedCalls` on the calling tool's result
 * message: what ran, with its arguments and status. Results are not recorded.
 */

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** The nested calls recorded on a tool result message. Pi omits arguments over its size limit; they read as `{}`. */
export const nestedCallsOf = (msg: unknown): NestedCall[] => {
  const calls = isRecord(msg) && msg.role === "toolResult" && isRecord(msg.nestedCalls) ? msg.nestedCalls.calls : undefined;
  if (!Array.isArray(calls)) return [];
  const out: NestedCall[] = [];
  for (const call of calls) {
    if (!isRecord(call) || typeof call.name !== "string" || !call.name) continue;
    out.push({
      name: call.name,
      args: isRecord(call.arguments) ? call.arguments : {},
      ...(call.status === "error" || call.status === "unfinished" ? { status: call.status } : {}),
      ...(typeof call.error === "string" && call.error ? { error: call.error } : {}),
    });
  }
  return out;
};

/** False when Pi dropped calls or arguments from the record, or calls had not finished. */
export const nestedRecordIncomplete = (msg: unknown): boolean =>
  isRecord(msg) && isRecord(msg.nestedCalls) && msg.nestedCalls.complete === false;

/** Only a complete record can tell us that the script made no other calls. */
export const scriptOnlyCalled = (msg: unknown, name: string): boolean => {
  if (!isRecord(msg) || msg.role !== "toolResult" || msg.toolName !== "codemode") return false;
  if (typeof msg.toolCallId !== "string" || !msg.toolCallId.trim()) return false;
  const record = msg.nestedCalls;
  if (!isRecord(record) || record.complete !== true || !Array.isArray(record.calls) || !record.calls.length) return false;

  // Codemode can also list model calls that Pi does not count as nested tools.
  const details = isRecord(msg.details) && Array.isArray(msg.details.calls) ? msg.details.calls : undefined;
  if (msg.details !== undefined && details?.length !== record.calls.length) return false;

  for (const [i, call] of record.calls.entries()) {
    if (!isRecord(call) || call.id !== `${msg.toolCallId}/${i + 1}` || call.name !== name) return false;
    if (!isRecord(call.arguments) || call.argumentsBytes !== undefined) return false;
    if (call.status !== "ok" && call.status !== "error") return false;
    if (details) {
      const other = details[i];
      if (!isRecord(other) || other.id !== call.id || other.name !== name ||
          other.status !== call.status || typeof other.args !== "string") return false;
    }
  }
  return true;
};

/**
 * Every tool call an entry holds, for recall: the calls of an assistant
 * message, or the nested calls recorded on a tool result.
 */
export const toolCallsOf = (msg: unknown): { name: string; arguments: Record<string, unknown> }[] => {
  if (!isRecord(msg)) return [];
  if (msg.role === "toolResult") return nestedCallsOf(msg).map((c) => ({ name: c.name, arguments: c.args }));
  if (!Array.isArray(msg.content)) return [];
  return msg.content.flatMap((part) =>
    isRecord(part) && part.type === "toolCall"
      ? [{ name: typeof part.name === "string" ? part.name : "", arguments: isRecord(part.arguments) ? part.arguments : {} }]
      : []);
};

/**
 * Blocks with each tool call followed by its nested calls as tool calls of
 * their own, under the parent's `#N`. For extractors that read tool calls
 * (files, commits, tracked commands), so a call made from a script counts
 * like one the model made directly. Pi records what a nested call printed only
 * when it failed (the start of it, as `error`); one that succeeded has the
 * script's result, marked `shared` when the script made other calls too. One
 * still running when the script ended is not known to have done anything, and
 * counts as failed.
 */
export const withNestedCalls = (blocks: NormalizedBlock[]): NormalizedBlock[] =>
  blocks.flatMap((b): NormalizedBlock[] => {
    if (b.kind !== "tool_call" || !b.nested?.length) return [b];
    const succeeded = { text: b.result?.text ?? "", isError: false, ...(b.nested.length > 1 ? { shared: true } : {}) };
    return [b, ...b.nested.map((n): NormalizedBlock => ({
      kind: "tool_call",
      name: n.name,
      args: n.args,
      sourceIndex: b.sourceIndex,
      result: n.status ? { text: sanitize(n.error ?? ""), isError: true } : succeeded,
    }))];
  });
