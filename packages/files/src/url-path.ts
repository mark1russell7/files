/**
 * URL paths: the slash at the end of a path, the join of path parts, and the test of a path under a base path.
 *
 * The functions use `/` as the only separator. They do not read a query, a fragment, a percent escape or the segments
 * `.` and `..`. The entry imports no module, so a browser can load it.
 *
 * Each function reads the characters in a loop, with no regular expression. Thus a long run of slashes costs time that
 * grows linearly with the length.
 */

/** The character code of `/`. */
const SLASH = 47;

/** The character code of the space. The characters before it are control characters, for example a tab and a line break. */
const SPACE = 32;

/** The character code of `\`. */
const BACKSLASH = 92;

/**
 * This function gives `path` with a percent escape for each `\`, space and control character before its first name. A URL parser drops
 * such a space and each tab and line break, and it reads `\` as `/`. Thus `/\host` and `/<tab>/host` are references to another host.
 */
function withSafeStart(path: string): string {
  let start = "";
  for (let index = 0; index < path.length; index += 1) {
    const code = path.charCodeAt(index);
    if (code > SPACE && code !== SLASH && code !== BACKSLASH) return start === "" ? path : start + path.slice(index);
    start += code === SLASH ? "/" : `%${code.toString(16).toUpperCase().padStart(2, "0")}`;
  }
  return start;
}

/** This function gives the index after the last character of `path` that is not a slash. It is 0 for slashes only. */
function endOfName(path: string): number {
  let end = path.length;
  while (end > 0 && path.charCodeAt(end - 1) === SLASH) end -= 1;
  return end;
}

/** This function gives the index of the first character of `path` before `end` that is not a slash. */
function startOfName(path: string, end: number): number {
  let start = 0;
  while (start < end && path.charCodeAt(start) === SLASH) start += 1;
  return start;
}

/**
 * This function removes the slashes at the end of `path`. A path of slashes only becomes `/`. The empty text stays empty.
 *
 * @example
 * ```ts
 * withoutEndSlash("/docs/"); // "/docs"
 * withoutEndSlash("/docs//"); // "/docs"
 * withoutEndSlash("//"); // "/"
 * ```
 */
export function withoutEndSlash(path: string): string {
  const end = endOfName(path);
  if (end === path.length) return path;
  return end === 0 ? "/" : path.slice(0, end);
}

/**
 * This function gives `path` with exactly one slash at its end. A run of slashes at the end becomes one slash. The empty
 * text becomes `/`.
 *
 * @example
 * ```ts
 * withEndSlash("/docs"); // "/docs/"
 * withEndSlash("/docs/"); // "/docs/"
 * withEndSlash(""); // "/"
 * ```
 */
export function withEndSlash(path: string): string {
  const end = endOfName(path);
  if (end === path.length - 1) return path;
  return end === 0 ? "/" : `${path.slice(0, end)}/`;
}

/**
 * This function joins the parts of a URL path with exactly one slash between two parts.
 *
 * - The result starts with one slash when the first part starts with a slash.
 * - The result ends with one slash when the last part ends with a slash.
 * - The function ignores each empty part. A part of slashes only adds no name.
 * - The function keeps the slashes inside a part.
 * - A run of slashes at the start becomes one slash. Before the first name, each `\`, space and control character gets its percent
 *   escape. Thus the result is not a reference to a different host, as `//host/path` and `/\host/path` are.
 * - A first part with no slash at its start can have a scheme, for example `https:` or `javascript:`. The function does not look for it,
 *   so start the first part with a slash when a user gives a part.
 *
 * @example
 * ```ts
 * joinUrlPath("/docs/", "/guide", "start/"); // "/docs/guide/start/"
 * joinUrlPath("/", "docs"); // "/docs"
 * joinUrlPath("/docs", "", "guide"); // "/docs/guide"
 * ```
 *
 * @returns The joined path. It is the empty text when each part is empty, and `/` when each part has slashes only.
 */
export function joinUrlPath(...parts: readonly string[]): string {
  let seen = false;
  let lead = false;
  let trail = false;
  let names = "";
  for (const part of parts) {
    if (part === "") continue;
    if (!seen) lead = part.charCodeAt(0) === SLASH;
    seen = true;
    trail = part.charCodeAt(part.length - 1) === SLASH;
    const end = endOfName(part);
    const start = startOfName(part, end);
    if (start === end) continue;
    const name = part.slice(start, end);
    names = names === "" ? name : `${names}/${name}`;
  }
  if (!seen) return "";
  if (names === "") return "/";
  return withSafeStart(`${lead ? "/" : ""}${names}${trail ? "/" : ""}`);
}

/**
 * This function tells if `path` is the base path `base` or a path under it. A path is under the base only at a slash.
 * Thus `/docs2` is not under `/docs`.
 *
 * - The function ignores the slashes at the end of `base`. Thus `/docs` and `/docs/` are the same base.
 * - The empty base and a base of slashes only are the root. Each path is under the root.
 * - The function compares the characters exactly. It does not change the case, the percent escapes or a run of slashes.
 * - The function does not resolve `.` and `..`. Thus `/docs/../admin` is under `/docs`. Give it the `pathname` of `new URL(path, origin)`
 *   when the path comes from a user.
 *
 * @example
 * ```ts
 * isUnderBase("/docs/x", "/docs/"); // true
 * isUnderBase("/docs", "/docs/"); // true
 * isUnderBase("/docs2", "/docs"); // false
 * ```
 */
export function isUnderBase(path: string, base: string): boolean {
  const end = endOfName(base);
  if (end === 0) return true;
  if (path.length < end) return false;
  for (let index = 0; index < end; index += 1) {
    if (path.charCodeAt(index) !== base.charCodeAt(index)) return false;
  }
  return path.length === end || path.charCodeAt(end) === SLASH;
}
