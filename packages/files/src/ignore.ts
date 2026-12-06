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
 *
 * A path uses `/`, and it is relative to the top of the tree. A folder of a file of rules is relative to the same top.
 */

/** One compiled rule of a `.gitignore` file. */
export interface IgnoreRule {
  /** This value is the expression that the subject of the rule must match from start to end. */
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
  for (let line of text.replace(/\r/g, "").split("\n")) {
    if (line === "" || line.startsWith("#")) continue;
    // Trailing spaces are not part of the rule, unless a backslash escapes them.
    line = line.replace(/(?<!\\)\s+$/, "");
    if (line === "") continue;
    let negate = false;
    if (line.startsWith("!")) {
      negate = true;
      line = line.slice(1);
    } else if (line.startsWith("\\!") || line.startsWith("\\#")) line = line.slice(1);
    let dirOnly = false;
    if (line.endsWith("/") && !line.endsWith("\\/")) {
      dirOnly = true;
      line = line.slice(0, -1);
    }
    if (line === "") continue;
    const anchored = line.includes("/");
    if (line.startsWith("/")) line = line.slice(1);
    const source = globSource(line);
    if (source === null) return null;
    rules.push({ regex: new RegExp(`^${source}$`), negate, dirOnly, anchored, base });
  }
  return rules;
}

/** This function translates one glob of git (wildmatch with the path flag) to the source of a regular expression, or `null`. */
function globSource(glob: string): string | null {
  let out = "";
  let at = 0;
  while (at < glob.length) {
    const char = glob[at] as string;
    if (char === "\\") {
      const next = glob[at + 1];
      if (next === undefined) return null;
      out += escapeRegex(next);
      at += 2;
      continue;
    }
    if (char === "*") {
      let stars = 1;
      while (glob[at + stars] === "*") stars += 1;
      const before = at === 0 || glob[at - 1] === "/";
      const after = at + stars === glob.length || glob[at + stars] === "/";
      if (stars >= 2 && before && after) {
        // `**/` at the start or in the middle matches no folder or many folders. `/**` at the end matches all inside.
        if (at + stars === glob.length) out += ".*";
        else {
          out += "(?:.*/)?";
          at += 1;
        }
      } else out += "[^/]*";
      at += stars;
      continue;
    }
    if (char === "?") {
      out += "[^/]";
      at += 1;
      continue;
    }
    if (char === "[") {
      let end = at + 1;
      if (glob[end] === "!" || glob[end] === "^") end += 1;
      if (glob[end] === "]") end += 1;
      while (end < glob.length && glob[end] !== "]") end += 1;
      if (end >= glob.length) return null;
      let body = glob.slice(at + 1, end);
      if (body.includes("[:") || body.includes("\\")) return null;
      let negate = false;
      if (body.startsWith("!") || body.startsWith("^")) {
        negate = true;
        body = body.slice(1);
      }
      const escaped = body.replace(/[\]\\^]/g, (match) => `\\${match}`);
      out += negate ? `(?!/)[^${escaped}]` : `(?!/)[${escaped}]`;
      at = end + 1;
      continue;
    }
    out += escapeRegex(char);
    at += 1;
  }
  return out;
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
  for (const rule of rules) {
    if (rule.dirOnly && !isDir) continue;
    if (rule.base !== "" && !path.startsWith(`${rule.base}/`)) continue;
    const relative = rule.base === "" ? path : path.slice(rule.base.length + 1);
    const subject = rule.anchored ? relative : relative.slice(relative.lastIndexOf("/") + 1);
    if (rule.regex.test(subject)) result = !rule.negate;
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
