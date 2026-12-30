/**
 * The rules of a `.gitignore` file: the compiled rules, and the test of a path against them, with no file system access.
 *
 * The syntax is the syntax of git (`gitignore(5)`):
 *
 * - A blank line or a line that starts with `#` is not a rule. `\#` and `\!` start a rule with that character.
 * - A rule that starts with `!` includes a path again. The last rule that matches a path decides.
 * - A rule that ends with `/` matches only a folder.
 * - A rule with a `/` at its start or in its middle matches the path from the folder of the file. Other rules match the last segment.
 * - `*` and `?` match characters in one segment. `[abc]`, `[!abc]` and `[^abc]` match one character of a segment.
 * - `**` as a whole segment matches zero or more segments.
 * - A line ends with a line feed, or with a carriage return and a line feed. Each other carriage return is a part of the rule.
 * - git compares bytes. Thus a `?` or a set matches one byte of the UTF-8 form of a name, not one character.
 *
 * A path uses `/`, and it is relative to the top of the tree. A folder of a file of rules is relative to the same top.
 */

import { GroupNames, starred } from "./wildcards.ts";

/** One compiled rule of a `.gitignore` file. */
export interface IgnoreRule {
  /**
   * This value is the expression that the subject of the rule must match from start to end. It has one character for each byte of the
   * UTF-8 form, so it reads a subject with only ASCII characters as it is.
   */
  readonly regex: RegExp;
  /** This value tells if the rule includes a path again (a rule that starts with `!`). */
  readonly negate: boolean;
  /** This value tells if the rule matches only a folder (a rule that ends with `/`). */
  readonly dirOnly: boolean;
  /** This value is true when the rule matches the whole path from its folder. It is false when the rule matches the last segment. */
  readonly anchored: boolean;
  /** This value is the folder of the `.gitignore` file, relative to the top of the tree, with no `/` at its end. The top is `""`. */
  readonly base: string;
}

/**
 * This function compiles the rules of one `.gitignore` text from the folder `base`. It gives `null` when a rule is not
 * certain, for example a POSIX class `[[:alpha:]]` or a set with no end. Then the caller knows that the rules are not complete.
 */
export function compileIgnore(text: string, base: string): IgnoreRule[] | null {
  const rules: IgnoreRule[] = [];
  // git skips a byte order mark at the start, and it reads the last line as a line with an end
  for (const raw of `${text.replace(/^\uFEFF/, "")}\n`.split(/\r?\n/)) {
    if (raw.startsWith("#")) continue;
    let line = withoutEndSpaces(raw);
    const negate = line.startsWith("!");
    if (negate) line = line.slice(1);
    const dirOnly = line.endsWith("/");
    if (dirOnly) line = line.slice(0, -1);
    if (line === "") continue;
    const anchored = line.includes("/");
    if (line.startsWith("/")) line = line.slice(1);
    const source = globSource(bytesOf(line));
    if (source === null) return null;
    rules.push({ regex: new RegExp(`^${source}$`), negate, dirOnly, anchored, base });
  }
  return rules;
}

/** This function removes the spaces at the end of a line. A backslash keeps the space after it, but not when it is an escaped backslash. */
function withoutEndSpaces(line: string): string {
  let end = line.length;
  while (line[end - 1] === " ") end -= 1;
  let slashes = 0;
  while (line[end - 1 - slashes] === "\\") slashes += 1;
  return line.slice(0, slashes % 2 === 1 ? end + 1 : end);
}

/** This function gives the UTF-8 form of a text, with one character for each byte. A text with only ASCII characters stays as it is. */
function bytesOf(text: string): string {
  if (/^[\x00-\x7f]*$/.test(text)) return text;
  return Array.from(new TextEncoder().encode(text), (byte) => String.fromCharCode(byte)).join("");
}

/** One segment of a `**` in a rule. git lets it match an empty name too. */
const ANY_FOLDER = "(?:[^/]*/)";

/** This function translates one glob of git (wildmatch with the path flag) to the source of a regular expression, or `null`. */
function globSource(glob: string): string | null {
  const names = new GroupNames();
  // git compares the text before the first special character by itself. Then `**` just after that text is at the start of the rest.
  const special = glob.search(/[*?[\\]/);
  const blocks: string[] = [];
  let block = "";
  let texts = [""];
  const add = (source: string): void => void (texts[texts.length - 1] += source);
  const endSegment = (after: string): void => {
    block += starred(names, "[^/]", texts) + after;
    texts = [""];
  };
  for (let at = 0; at < glob.length; at += 1) {
    const char = glob[at] as string;
    if (char === "*") {
      const first = at;
      while (glob[at + 1] === "*") at += 1;
      const before = first === special || glob[first - 1] === "/";
      const next = glob[at + 1];
      const escapedSlash = next === "\\" && glob[at + 2] === "/";
      if (at === first || !before || (next !== undefined && next !== "/" && !escapedSlash)) {
        texts.push("");
        continue;
      }
      if (escapedSlash) return null;
      // `**/` at the start or in the middle matches no folder or many folders. `/**` at the end matches all inside.
      endSegment("");
      blocks.push(block);
      block = "";
      if (next === undefined) texts.push("");
      else at += 1;
    } else if (char === "/") endSegment("/");
    else if (char === "?") add("[^/]");
    else if (char === "[") {
      const set = setAt(glob, at);
      if (set === null) return null;
      add(set.source);
      at = set.end;
    } else if (char === "\\") {
      at += 1;
      const next = glob[at];
      if (next === undefined) return null;
      if (next === "/") endSegment("/");
      else add(escapeRegex(next));
    } else add(escapeRegex(char));
  }
  endSegment("");
  return starred(names, ANY_FOLDER, [...blocks, block]);
}

/** This function translates the set at `open` to its source, with the index of its `]`. It gives `null` for a set with no end, a class or a backslash. */
function setAt(glob: string, open: number): { readonly source: string; readonly end: number } | null {
  const negate = glob[open + 1] === "!" || glob[open + 1] === "^";
  const start = open + (negate ? 2 : 1);
  // A `]` that is the first character of the set is one of its characters
  const end = glob.indexOf("]", start + 1);
  if (end === -1) return null;
  const body = glob.slice(start, end);
  if (body.includes("[:") || body.includes("\\")) return null;
  let chars = "";
  for (let at = 0; at < body.length; at += 1) {
    const from = body[at] as string;
    chars += escapeSet(from);
    // A range with its ends in the wrong order has only its first character
    if (body[at + 1] === "-" && at + 2 < body.length) {
      const to = body[at + 2] as string;
      if (from <= to) chars += `-${escapeSet(to)}`;
      at += 2;
    }
  }
  return { source: `(?!/)[${negate ? "^" : ""}${chars}]`, end };
}

/** This function escapes one character of a set. */
function escapeSet(char: string): string {
  return /[\]\\^-]/.test(char) ? `\\${char}` : char;
}

/** This function escapes one character for a regular expression. */
function escapeRegex(char: string): string {
  return /[.*+?^${}()|[\]\\/]/.test(char) ? `\\${char}` : char;
}

/**
 * This function tells if the rules ignore the path itself. The last rule that matches the path decides. The rules are in
 * the order of precedence: the rules of a folder come after the rules of the folders above it. This function does not
 * examine the folders above the path. A walk that stops at an ignored folder needs no more. Otherwise, use `isIgnoredPath`.
 */
export function isIgnored(path: string, isDir: boolean, rules: readonly IgnoreRule[]): boolean {
  let result = false;
  const bytes = bytesOf(path) === path ? (text: string): string => text : bytesOf;
  for (const rule of rules) {
    if (rule.dirOnly && !isDir) continue;
    if (rule.base !== "" && !path.startsWith(`${rule.base}/`)) continue;
    const relative = rule.base === "" ? path : path.slice(rule.base.length + 1);
    const subject = rule.anchored ? relative : relative.slice(relative.lastIndexOf("/") + 1);
    if (rule.regex.test(bytes(subject))) result = !rule.negate;
  }
  return result;
}

/**
 * This function tells if git ignores the path, as `git check-ignore --no-index` does. A path in an ignored folder is
 * ignored. A rule with `!` does not include it again, because git does not read an ignored folder.
 */
export function isIgnoredPath(path: string, isDir: boolean, rules: readonly IgnoreRule[]): boolean {
  const parts = path.split("/");
  for (let depth = 1; depth < parts.length; depth++) if (isIgnored(parts.slice(0, depth).join("/"), true, rules)) return true;
  return isIgnored(path, isDir, rules);
}
