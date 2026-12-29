export interface LineageEntryLike {
  id?: string;
  type?: string;
  message?: { role?: string };
}

export interface LineageSessionManagerLike {
  getBranch: () => LineageEntryLike[];
  getEntries?: () => LineageEntryLike[];
}

export function activeLineage(manager: LineageSessionManagerLike) {
  let branch: LineageEntryLike[] | undefined;
  try { branch = manager.getBranch() ?? []; } catch {}
  let entries = branch;
  if (!entries?.length) {
    try { entries = manager.getEntries?.(); } catch {}
  }
  const ids = new Set<string>();
  for (const entry of entries ?? []) if (entry.id) ids.add(entry.id);
  return { ids, branch };
}

export const getActiveLineageEntryIds = (manager: LineageSessionManagerLike) => activeLineage(manager).ids;
