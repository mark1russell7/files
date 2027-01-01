/** The codes of the errors of `node:fs`, for each function of the package that reads a path that can be absent. */

/**
 * The codes of the errors that tell that no entry is at a path. For a path under a file, Windows gives `ENOENT` and Linux
 * gives `ENOTDIR`. The other codes are for a loop of links, and for a name that no file can have.
 */
const NO_ENTRY: ReadonlySet<string> = new Set(["ENOENT", "ENOTDIR", "ELOOP", "ENAMETOOLONG", "EINVAL", "ERR_INVALID_ARG_VALUE"]);

/** This function gives the code of an error of `node:fs`, or an empty text. An error of another realm, for example of `node:vm`, also has its code. */
export function codeOf(error: unknown): string {
  const code = (error as { readonly code?: unknown } | null | undefined)?.code;
  return typeof code === "string" ? code : "";
}

/** This function gives `undefined` for an error that tells that no entry is at the path. It throws each other error. */
export function noEntry(error: unknown): undefined {
  if (NO_ENTRY.has(codeOf(error))) return undefined;
  throw error;
}

/** This function tells if the error is the error of a path that does not exist, or of a path under a file. */
export function isMissing(error: unknown): boolean {
  const code = codeOf(error);
  return code === "ENOENT" || code === "ENOTDIR";
}
