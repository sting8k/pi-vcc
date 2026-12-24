import type { SessionMessageEntry } from "@earendil-works/pi-coding-agent";

type AgentMessage = SessionMessageEntry["message"];
type ToolResultMessage = Extract<AgentMessage, { role: "toolResult" }>;

export interface CallOutcome {
  isError: boolean;
  /** Absent for a call Pi never ran. */
  message?: ToolResultMessage;
}

/**
 * How each tool call part ended. A result comes before the next assistant
 * message; past it, the same id belongs to a later call. Calls that share an
 * id within a message take its results in order, as Pi records them. Pi runs
 * no call of an aborted or errored message. Any other call without a result
 * has no entry: how it ended is unknown.
 */
export const outcomesByCall = (messages: AgentMessage[]): Map<unknown, CallOutcome> => {
  const outcomes = new Map<unknown, CallOutcome>();
  let open = new Map<string, { name: string }[]>();
  for (const msg of messages) {
    if (msg.role === "assistant") {
      open = new Map();
      if (!Array.isArray(msg.content)) continue;
      const neverRan = msg.stopReason === "aborted" || msg.stopReason === "error";
      for (const part of msg.content) {
        if (part.type !== "toolCall") continue;
        if (neverRan) {
          outcomes.set(part, { isError: true });
          continue;
        }
        const waiting = open.get(part.id);
        if (waiting) waiting.push(part);
        else open.set(part.id, [part]);
      }
    } else if (msg.role === "toolResult") {
      const waiting = open.get(msg.toolCallId) ?? [];
      const at = waiting.findIndex((part) => part.name === msg.toolName);
      if (at < 0) continue;
      const [part] = waiting.splice(at, 1);
      outcomes.set(part, { isError: msg.isError, message: msg });
    }
  }
  return outcomes;
};
