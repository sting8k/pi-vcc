import type { SessionMessageEntry } from "@earendil-works/pi-coding-agent";
import type { NestedCall, NormalizedBlock } from "../types";
import { textOf } from "./content";
import { nestedCallsOf } from "./nested-calls";
import { sanitize } from "./sanitize";

type AgentMessage = SessionMessageEntry["message"];

/**
 * Nested calls per tool call part. Pi records them on the call's result
 * message, which sits before the next assistant message; past it, a reused
 * id (after an interrupted call) belongs to a later call.
 */
const nestedByCallPart = (messages: AgentMessage[]): Map<unknown, NestedCall[]> => {
  const byPart = new Map<unknown, NestedCall[]>();
  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i];
    if (msg.role !== "assistant" || !Array.isArray(msg.content)) continue;
    const open = new Map<string, unknown>();
    for (const part of msg.content) {
      if (part.type === "toolCall" && typeof part.id === "string") open.set(part.id, part);
    }
    for (let j = i + 1; j < messages.length && open.size > 0; j++) {
      const res = messages[j];
      if (res.role === "assistant") break;
      if (res.role !== "toolResult" || !open.has(res.toolCallId)) continue;
      const nested = nestedCallsOf(res);
      if (nested.length > 0) byPart.set(open.get(res.toolCallId), nested);
      open.delete(res.toolCallId);
    }
  }
  return byPart;
};

const normalizeOne = (
  msg: AgentMessage,
  msgIndex: number | undefined,
  nestedByPart: Map<unknown, NestedCall[]>,
): NormalizedBlock[] => {
  if (msg.role === "user") {
    const blocks: NormalizedBlock[] = [];
    const text = sanitize(textOf(msg.content));
    const injected = (msg as { injected?: boolean }).injected === true;
    if (text) blocks.push({ kind: "user", text, sourceIndex: msgIndex, ...(injected ? { injected } : {}) });
    if (msg.content && typeof msg.content !== "string") {
      for (const part of msg.content) {
        if (part.type === "image") {
          blocks.push({ kind: "user", text: `[image: ${part.mimeType}]`, sourceIndex: msgIndex });
        }
      }
    }
    return blocks.length > 0 ? blocks : [{ kind: "user", text: "", sourceIndex: msgIndex }];
  }

  if (msg.role === "bashExecution") {
    const cmd = msg.command ?? "";
    const out = msg.output ?? "";
    const exit = msg.exitCode;
    return [{ kind: "bash", command: cmd, output: out, exitCode: exit, sourceIndex: msgIndex }];
  }

  if (msg.role === "toolResult") {
    return [{
      kind: "tool_result",
      name: msg.toolName,
      text: sanitize(textOf(msg.content)),
      sourceIndex: msgIndex,
    }];
  }

  if (msg.role === "assistant") {
    if (!msg.content) return [];
    if (typeof msg.content === "string") {
      return [{ kind: "assistant", text: sanitize(msg.content), sourceIndex: msgIndex }];
    }

    const blocks: NormalizedBlock[] = [];
    for (const part of msg.content) {
      if (part.type === "text") {
        blocks.push({ kind: "assistant", text: sanitize(part.text), sourceIndex: msgIndex });
      } else if (part.type === "toolCall") {
        const nested = nestedByPart.get(part);
        blocks.push({
          kind: "tool_call",
          name: part.name,
          args: part.arguments,
          sourceIndex: msgIndex,
          ...(nested ? { nested } : {}),
        });
      }
    }
    return blocks;
  }

  return [];
};

/**
 * Normalize messages to blocks. `sourceIndices`, when provided, supplies the
 * session-global `#N` index per input position (see src/core/global-indices.ts).
 * A missing entry yields `sourceIndex: undefined`, which downstream renderers
 * display as no ref — never a window-relative number. Omitted entirely, the
 * legacy positional behavior is preserved (used by callers/tests that have no
 * index space to map into).
 */
export const normalize = (
  messages: SessionMessageEntry["message"][],
  sourceIndices?: Array<number | undefined>,
): NormalizedBlock[] => {
  const nestedByPart = nestedByCallPart(messages);
  return messages.flatMap((msg, i) => normalizeOne(msg, sourceIndices ? sourceIndices[i] : i, nestedByPart));
};


