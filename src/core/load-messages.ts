import type { Message } from "@earendil-works/pi-ai";
import { extensionMessage, renderExtensionMessage, renderMessage, type RenderedEntry } from "./render-entries";
import { forEachJsonlLine } from "./jsonl";
import { createGlobalIndexBuilder, isExtensionMessageEntry } from "./global-indices";

export interface LoadedMessages {
  rendered: RenderedEntry[];
  rawMessages: Message[];
}

/**
 * Load extension messages too, each under the `#N` of the entry it came after
 * (or of the first entry after it, when nothing shown comes before).
 */
export interface ExtensionMessageOptions {
  /** `customType` values to leave out (the `skipCustomTypes` setting). */
  skipTypes: readonly string[];
}

const isExcludedFromContext = (message: any): boolean =>
  message.role === "bashExecution" && Boolean(message.excludeFromContext);

export const loadAllMessages = (
  sessionFile: string,
  full: boolean,
  allowedEntryIds?: Set<string>,
  extensionMessages?: ExtensionMessageOptions,
): LoadedMessages => {
  const rendered: RenderedEntry[] = [];
  const rawMessages: Message[] = [];
  // Counting rule shared with src/core/global-indices.ts — both index
  // spaces must agree by construction.
  const places = createGlobalIndexBuilder();
  // Extension messages with no shown entry before them, by id, until the
  // first shown entry after them is read.
  const waiting = new Map<string, any>();

  const pushExtensionMessage = (entry: any, index: number) => {
    const shown = renderExtensionMessage(entry, index, full);
    if (!shown) return;
    rendered.push(shown);
    rawMessages.push(extensionMessage(entry));
  };

  const processLine = (line: Buffer) => {
    if (line.length === 0) return;
    let entry: any;
    try { entry = JSON.parse(line.toString("utf8")); } catch { return; }
    const place = places.add(entry);
    const onPath = !allowedEntryIds || allowedEntryIds.has(entry.id);

    if (place.index === undefined) {
      if (!extensionMessages || !onPath) return;
      if (!isExtensionMessageEntry(entry) || extensionMessages.skipTypes.includes(entry.customType)) return;
      if (place.after !== undefined) pushExtensionMessage(entry, place.after);
      else if (typeof entry.id === "string") waiting.set(entry.id, entry);
      return;
    }

    // In reading order: they come before the entry they are reached through,
    // also when that entry is on another branch and is not shown here.
    for (const id of place.before ?? []) {
      const held = waiting.get(id);
      if (!held) continue;
      waiting.delete(id);
      pushExtensionMessage(held, place.index);
    }

    // Pi >= 1.0 persists the prompt/tool loadout as `role: "system"` message
    // entries, and a `!!` shell command as a bashExecution message with
    // excludeFromContext set, which Pi never sends to the model. Both still
    // occupy a `#N` index (shared counting rule), but recall never renders or
    // searches them.
    if (onPath && entry.message.role !== "system" && !isExcludedFromContext(entry.message)) {
      rendered.push(renderMessage(entry.message, place.index, full));
      rawMessages.push(entry.message);
    }
  };

  // Streamed via forEachJsonlLine: large sessions can exceed V8's maximum
  // string length before parsing even starts. A missing file yields an empty
  // result — Pi does not create a new session's JSONL until its first
  // persisted entry.
  forEachJsonlLine(sessionFile, processLine);

  return { rendered, rawMessages };
};
