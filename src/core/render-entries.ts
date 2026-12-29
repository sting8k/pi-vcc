import type { Message, ToolCall } from "@earendil-works/pi-ai";
import { clip, textOf } from "./content";
import { nestedCallsOf, nestedRecordIncomplete } from "./nested-calls";
import { summarizeToolArgs, extractPaths, TOOL_ARG_CHARS } from "./tool-args";

export interface RenderedEntry {
  index: number;
  role: string;
  summary: string;
  files?: string[];
  /**
   * Set on an extension message: it has no `#N` of its own, and `index` is the
   * entry it came after (the first entry after it, when nothing shown comes
   * before). `expand` and `range` of that `#N` show it with the entry.
   */
  attached?: true;
}

/** The message form of an extension message entry, as search and expand read it. */
export const extensionMessage = (entry: any): Message =>
  ({ role: "custom", customType: entry.customType, content: entry.content }) as unknown as Message;

/** An extension message, shown under the `#N` of another entry (`index`). Empty text gives null. */
export const renderExtensionMessage = (entry: any, index: number, full = false): RenderedEntry | null => {
  const text = textOf(entry.content);
  if (!text.trim()) return null;
  return {
    index,
    role: `ext:${typeof entry.customType === "string" && entry.customType ? entry.customType : "unknown"}`,
    summary: full ? text : clip(text, 300),
    attached: true,
  };
};

const toolCallParts = (content: Message["content"]): ToolCall[] => {
  if (!content || typeof content === "string") return [];
  return (content as { type: string }[]).filter((c): c is ToolCall => c.type === "toolCall");
};

const toolCalls = (content: Message["content"], full: boolean): string => {
  return toolCallParts(content)
    .map((c) => `${c.name}(${summarizeToolArgs(c.arguments, full)})`)
    .join(", ");
};

const NESTED_ERROR_CHARS = 100;

/**
 * The calls a tool made itself (a codemode script's `tools.*` calls), which
 * Pi records on its result: what ran and what failed. Without this line the
 * result shows only the script's output.
 */
const nestedCallsLine = (msg: Message, full: boolean): string => {
  const calls = nestedCallsOf(msg);
  if (calls.length === 0) return "";
  const items = calls.map((c) => {
    const error = c.error && !full && c.error.length > NESTED_ERROR_CHARS ? `${c.error.slice(0, NESTED_ERROR_CHARS)}\u2026` : c.error;
    const status = c.status === "error" ? ` [error${error ? `: ${error}` : ""}]` : c.status ? ` [${c.status}]` : "";
    return `${c.name}(${summarizeToolArgs(c.args, full)})${status}`;
  });
  const text = items.join(", ");
  const line = full || text.length <= TOOL_ARG_CHARS ? text : `${text.slice(0, TOOL_ARG_CHARS)}\u2026`;
  return `calls: ${line}${nestedRecordIncomplete(msg) ? " [record incomplete]" : ""}`;
};

const extractFilesFromContent = (content: Message["content"]): string[] => {
  return toolCallParts(content).flatMap((c) => extractPaths(c.arguments));
};

export const searchFields = (msg: Message, attached: boolean) => {
  if (attached) {
    const type = "customType" in msg ? msg.customType : undefined;
    return { role: `ext:${typeof type === "string" && type ? type : "unknown"}`, attached: true as const, summary: "" };
  }
  if (msg.role === "user") return { role: "user", summary: "" };
  if (msg.role === "toolResult") return { role: "tool_result", summary: "" };
  if ((msg as any).role === "bashExecution") return { role: "bash", summary: "" };
  return { role: "assistant", summary: "", files: extractFilesFromContent(msg.content) };
};

export const renderMessage = (msg: Message, index: number, full = false): RenderedEntry => {
  if (msg.role === "user") {
    return { index, role: "user", summary: full ? textOf(msg.content) : clip(textOf(msg.content), 300) };
  }
  if (msg.role === "toolResult") {
    const text = full ? textOf(msg.content) : clip(textOf(msg.content), 200);
    // Before the output, so a long output clipped later does not take it away.
    const calls = nestedCallsLine(msg, full);
    return {
      index, role: "tool_result",
      summary: `[${msg.toolName}] ${calls ? `${calls}\n` : ""}${text}`,
    };
  }
  // bashExecution has command+output instead of content
  if ((msg as any).role === "bashExecution") {
    const cmd = (msg as any).command ?? "";
    const out = (msg as any).output ?? "";
    const text = full ? `$ ${cmd}\n${out}` : clip(`$ ${cmd}\n${out}`, 300);
    return { index, role: "bash", summary: text };
  }
  const text = full ? textOf(msg.content) : clip(textOf(msg.content), 300);
  const tools = toolCalls(msg.content, full);
  const files = extractFilesFromContent(msg.content);
  const summary = tools ? `${tools}\n${text}` : text;
  return { index, role: "assistant", summary, ...(files.length > 0 && { files }) };
};


