/**
 * Session-global message indices — the single definition of the `#N` index space.
 *
 * Recall (`src/core/load-messages.ts`) numbers every `type == "message"` entry
 * in session-file order, counting across compaction windows and abandoned
 * branches. Compaction summaries must emit the same numbers, but `normalize`
 * historically numbered the selected window from zero. This module owns the
 * counting rule so both sides agree by construction.
 *
 * Ported from k0valik/pi-blackhole commit f82e07a (issue #28); the file
 * fallback streams via forEachJsonlLine instead of readFileSync so giant
 * sessions stay within PR #26's memory bounds.
 */
import { forEachJsonlLine } from "./jsonl";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

/** Entries counted by the global `#N` index: persisted message entries. */
export const isCountedMessageEntry = (entry: any): boolean =>
  entry?.type === "message" && entry.message != null;

/**
 * A counted message recall never shows: the prompt/tool loadout Pi >= 1.0
 * persists as `role: "system"`, and a `!!` shell command, which Pi never sends
 * to the model. It keeps its `#N`, but nothing is reached through it.
 */
export const isHiddenFromRecall = (message: any): boolean =>
  message.role === "system" || (message.role === "bashExecution" && Boolean(message.excludeFromContext));

/** `customType` of the message `/pi-vcc-recall` posts. */
export const RECALL_COMMAND_TYPE = "vcc-recall";

/**
 * A message an extension added with `sendMessage` (a background job result, a
 * relayed chat message). The model read it, but it is not counted: counting it
 * would move the `#N` of every later entry and break the refs in summaries
 * already written. It is reached through the entry it came after instead, or,
 * when no shown entry comes before it (a handoff note that opens a session),
 * through the first one after it.
 *
 * The output of `/pi-vcc-recall` is left out, as the recall tool's own result
 * is left out of search: recall results would match the next search for the
 * same words.
 */
export const isExtensionMessageEntry = (entry: any): boolean =>
  entry?.type === "custom_message" && entry.customType !== RECALL_COMMAND_TYPE;

/** Where one entry sits in the `#N` space. */
export interface EntryPlace {
  /** Its own `#N`, when it is a counted entry. */
  index?: number;
  /**
   * For an entry that is not counted: the `#N` of the entry it came after,
   * i.e. the nearest counted entry recall shows on its parent chain. Following
   * parents, not file order, keeps it on the same conversation path.
   */
  after?: number;
  /**
   * On a counted entry recall shows: ids of the extension messages that had no
   * shown entry before them and are reached through this one. The first such
   * entry in the file takes them, so a later branch never changes their `#N`.
   */
  before?: string[];
}

/**
 * Accumulates the id → global-index mapping one entry at a time so both the
 * in-memory array path and the streaming file path share one counting rule.
 *
 * Entries without a usable id are still counted (they occupy an index) but
 * produce no map entry. Duplicate ids are ambiguous — dropped fail-closed so
 * callers emit no ref instead of a wrong one.
 */
export const createGlobalIndexBuilder = () => {
  const byId = new Map<string, number>();
  const ambiguous = new Set<string>();
  // Every entry id → the `#N` recall shows at or before it on its path.
  const shownAt = new Map<string, number>();
  const seen = new Set<string>();
  // Extension messages with no shown entry before them, by the id of the last
  // entry on their path so far; `placed` once a shown entry took them.
  const waiting = new Map<string, string[]>();
  const placed = new Set<string>();
  let messageIndex = 0;

  const usableId = (entry: any): string | undefined =>
    typeof entry?.id === "string" && entry.id.length > 0 ? entry.id : undefined;
  const setRef = (id: string, index: number) => {
    if (byId.has(id) || ambiguous.has(id)) {
      byId.delete(id);
      ambiguous.add(id);
    } else {
      byId.set(id, index);
    }
  };
  const setShownAt = (id: string | undefined, index: number | undefined) => {
    if (!id) return;
    // A repeated id cannot be followed: entries after it get no anchor.
    if (seen.has(id)) { shownAt.delete(id); return; }
    seen.add(id);
    if (index !== undefined) shownAt.set(id, index);
  };

  const wait = (id: string | undefined, repeated: boolean, ids: string[]) => {
    if (!id) return;
    // A repeated id cannot be followed: nothing waits behind it.
    if (repeated) waiting.delete(id);
    else if (ids.length > 0) waiting.set(id, ids);
  };

  return {
    add(entry: any): EntryPlace {
      const id = usableId(entry);
      const parentId = typeof entry?.parentId === "string" ? entry.parentId : undefined;
      const parentAt = parentId === undefined ? undefined : shownAt.get(parentId);
      const carried = (parentId === undefined ? undefined : waiting.get(parentId)) ?? [];
      const repeated = id !== undefined && seen.has(id);
      if (!isCountedMessageEntry(entry)) {
        setShownAt(id, parentAt);
        const own = id && isExtensionMessageEntry(entry) ? id : undefined;
        if (parentAt !== undefined) {
          if (own) setRef(own, parentAt);
          return { after: parentAt };
        }
        if (own && repeated) { byId.delete(own); ambiguous.add(own); }
        wait(id, repeated, own ? [...carried, own] : carried);
        return {};
      }
      const index = messageIndex++;
      if (id) setRef(id, index);
      if (isHiddenFromRecall(entry.message)) {
        setShownAt(id, parentAt);
        if (parentAt === undefined) wait(id, repeated, carried);
        return { index };
      }
      setShownAt(id, index);
      const before = carried.filter((x) => !placed.has(x) && !ambiguous.has(x));
      for (const x of before) { placed.add(x); setRef(x, index); }
      return before.length > 0 ? { index, before } : { index };
    },
    map: () => byId,
  };
};

/**
 * Map session entry ids to the `#N` that reaches them: for a counted message
 * entry its own index (position among counted entries in array order, which
 * matches session-file order), for an extension message the entry it came
 * after, or the first one after it when nothing shown comes before.
 */
export const buildGlobalIndexById = (entries: readonly any[]): Map<string, number> => {
  const b = createGlobalIndexBuilder();
  for (const entry of entries) b.add(entry);
  return b.map();
};

/**
 * Build the same map by streaming a session JSONL file. Malformed lines are
 * skipped silently (load-messages already skips them). Returns undefined when
 * the file cannot be read (missing or IO error).
 */
export const loadGlobalIndexById = (sessionFile: string): Map<string, number> | undefined => {
  const b = createGlobalIndexBuilder();
  let ok: boolean;
  try {
    ok = forEachJsonlLine(sessionFile, (line) => {
      if (line.length === 0) return;
      try {
        b.add(JSON.parse(line.toString("utf8")));
      } catch {
        // Corrupt lines are silently dropped by pi too.
      }
    });
  } catch {
    return undefined;
  }
  return ok ? b.map() : undefined;
};

/** Prefer the in-memory tree, which is in the same order as the session file. */
export const getSessionGlobalIndexById = (
  sessionManager: ExtensionContext["sessionManager"] | undefined,
): Map<string, number> | undefined => {
  try {
    const entries = sessionManager?.getEntries?.();
    if (Array.isArray(entries)) return buildGlobalIndexById(entries);
  } catch {}
  try {
    const file = sessionManager?.getSessionFile?.();
    if (typeof file === "string" && file) return loadGlobalIndexById(file);
  } catch {}
};
