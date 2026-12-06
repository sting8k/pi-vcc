import type { NestedCall, NormalizedBlock } from "../types";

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
 * like one the model made directly.
 */
export const withNestedCalls = (blocks: NormalizedBlock[]): NormalizedBlock[] =>
  blocks.flatMap((b): NormalizedBlock[] =>
    b.kind === "tool_call" && b.nested?.length
      ? [b, ...b.nested.map((n): NormalizedBlock => ({ kind: "tool_call", name: n.name, args: n.args, sourceIndex: b.sourceIndex }))]
      : [b]);
