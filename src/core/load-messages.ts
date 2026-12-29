import type { Message } from "@earendil-works/pi-ai";
import { extensionMessage, renderExtensionMessage, renderMessage, type RenderedEntry } from "./render-entries";
import { withSessionFile, type RecordLocation, type SessionFile } from "./jsonl";
import { createGlobalIndexBuilder, isExtensionMessageEntry, isHiddenFromRecall } from "./global-indices";
import { textOf } from "./content";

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

/** A position, not a copy of the message. The index is shared with summaries. */
export interface MessageRef {
  at: RecordLocation;
  index: number;
  attached: boolean;
  onPath: boolean;
}

export const readMessage = (file: SessionFile, ref: MessageRef): Message => {
  const entry = file.read(ref.at);
  return ref.attached ? extensionMessage(entry) : entry.message;
};

export const render = (ref: MessageRef, msg: Message, full = false): RenderedEntry => {
  if (!ref.attached) return renderMessage(msg, ref.index, full);
  const entry = renderExtensionMessage(msg, ref.index, full);
  if (!entry) throw new Error("Empty attached message");
  return entry;
};

export type VisitMessage = (ref: MessageRef, msg: Message) => void;

export function scanMessages(
  file: SessionFile,
  allowedEntryIds: Set<string> | undefined,
  extensionMessages: ExtensionMessageOptions | undefined,
  visit: VisitMessage,
) {
  // Counting rule shared with src/core/global-indices.ts — both index
  // spaces must agree by construction.
  const places = createGlobalIndexBuilder();
  // Extension messages with no shown entry before them, by id, until the
  // first shown entry after them is read.
  const waiting = new Map<string, RecordLocation>();
  const onPath = (entry: any) => !allowedEntryIds || allowedEntryIds.has(entry.id);

  const pushExtensionMessage = (entry: any, at: RecordLocation, index: number) => {
    const msg = extensionMessage(entry);
    let visible = false;
    for (const part of file.parts(textOf(msg.content))) {
      if (part.trim()) { visible = true; break; }
    }
    if (!visible) return;
    visit({ at, index, attached: true, onPath: onPath(entry) }, msg);
  };

  file.scan((entry, at) => {
    const place = places.add(entry);
    if (place.index === undefined) {
      if (!extensionMessages || !isExtensionMessageEntry(entry) || extensionMessages.skipTypes.includes(entry.customType)) return;
      if (place.after !== undefined) pushExtensionMessage(entry, at, place.after);
      else if (typeof entry.id === "string") waiting.set(entry.id, at);
      return;
    }

    // In reading order: they come before the entry they are reached through,
    // also when that entry is on another branch and is not shown here.
    for (const id of place.before ?? []) {
      const held = waiting.get(id);
      if (!held) continue;
      waiting.delete(id);
      pushExtensionMessage(file.read(held), held, place.index);
    }

    // A hidden entry still occupies a `#N` index (shared counting rule), but
    // recall never renders or searches it.
    const msg = entry.message;
    if (isHiddenFromRecall(msg)) return;
    visit({ at, index: place.index, attached: false, onPath: onPath(entry) }, msg);
  });
}

export const loadAllMessages = (
  sessionFile: string,
  full: boolean,
  allowedEntryIds?: Set<string>,
  extensionMessages?: ExtensionMessageOptions,
): LoadedMessages => withSessionFile(sessionFile, (file) => {
  const rendered: RenderedEntry[] = [];
  const rawMessages: Message[] = [];
  scanMessages(file, allowedEntryIds, extensionMessages, (ref, msg) => {
    if (!ref.onPath) return;
    rendered.push(render(ref, msg, full));
    rawMessages.push(msg);
  });
  return { rendered, rawMessages };
}, true);
