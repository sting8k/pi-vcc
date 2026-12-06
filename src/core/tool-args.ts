export const PATH_KEYS = ["path", "file_path", "filePath", "file"] as const;

export const extractPath = (args: Record<string, unknown>): string | null => {
  for (const key of ["path", "file_path", "filePath", "file"]) {
    if (typeof args[key] === "string") return args[key] as string;
  }
  return null;
};

/** Every file a tool call names: its single path arg, else a string-array `paths` arg (multi-file edit tools). */
export const extractPaths = (args: Record<string, unknown>): string[] => {
  const one = extractPath(args);
  if (one) return [one];
  return Array.isArray(args.paths)
    ? args.paths.filter((p): p is string => typeof p === "string" && p !== "")
    : [];
};

/** Chars of a command, query or script shown per call in recall lists; `expand` shows all of it. */
export const TOOL_ARG_CHARS = 300;

const TEXT_ARG_KEYS = ["command", "query", "code"] as const;

/**
 * A tool call's arguments on one recall line: its path, else its command,
 * query or script (`code`), else only the argument names. A text clipped for
 * a list ends in an ellipsis, so a cut command is not read as the whole one.
 */
export const summarizeToolArgs = (args: Record<string, unknown>, full = false): string => {
  const [path, ...more] = extractPaths(args);
  if (path) return `path=${path}${more.length ? ` +${more.length}` : ""}`;
  for (const key of TEXT_ARG_KEYS) {
    const value = args[key];
    if (typeof value !== "string") continue;
    return `${key}=${full || value.length <= TOOL_ARG_CHARS ? value : `${value.slice(0, TOOL_ARG_CHARS)}\u2026`}`;
  }
  return Object.keys(args).join(", ");
};
