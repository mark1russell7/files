/**
 * Globs: a glob pattern to a regular expression, with no file system access.
 *
 * The syntax:
 *
 * - `*` matches characters in one segment of a path.
 * - `**` as a whole segment matches zero or more segments. Thus `a/**` matches `a`, and `**\/b` matches `b`.
 * - `?` matches one character of a segment. One character is one code point, for example one letter or one emoji.
 * - `[abc]` or `[!abc]` matches one character of a set, or one character that is not in the set. `[^abc]` is the same as `[!abc]`. A range is
 *   for example `[a-z]`. A `]` that is the first character of the set is one of its characters.
 * - `{a,b}` matches one of the alternatives. The alternatives can have globs, groups and a `/`. A glob with a group matches the same
 *   paths as the globs with each alternative in its place.
 *
 * With the option `slash`, the wildcards also match a `/`, and `**` has the same meaning as `*`.
 *
 * These forms have no special meaning, and the functions read each of them as plain text: a `!` before a pattern, `@(a|b)` and the other
 * extended globs, and the range `{1..3}`. A class such as `[[:alpha:]]` is the set of its characters. The group `{a}` has one alternative.
 *
 * A pattern uses `/`. The functions read a `\` as `/`, and they remove a leading `./`.
 */

import { normalize, pathExpression } from "./glob-source.ts";

/** The options of a match. */
export interface GlobOptions {
  /**
   * The value `true` (the default) lets `*`, `?`, `**` and a set match a `.` at the start of a segment.
   * With `false`, a dot entry matches only a pattern segment that starts with `.`, as in a shell.
   */
  readonly dot?: boolean | undefined;
  /**
   * The value `true` lets `*`, `?` and a negated set also match a `/`. Then `**` has the same meaning as `*`, and
   * `a/**` does not match `a`. The package patterns of pnpm have this rule, for example `*` for `@scope/name`.
   * The default is `false`.
   */
  readonly slash?: boolean | undefined;
}

/** The characters that make a pattern a glob. */
const GLOB_CHARS = /[*?[\]{}]/;

/** This function tells if `pattern` has a glob character. */
export function isGlob(pattern: string): boolean {
  return GLOB_CHARS.test(pattern);
}

/**
 * This function gives a regular expression that matches a whole relative path with `/` for `glob`. The time of a match is in proportion
 * to the length of the path.
 * @throws RangeError when the groups of the glob give more than 4,096 patterns, patterns with more than 4,096 wildcards, or more than 100
 * levels of groups.
 */
export function globToRegExp(glob: string, options: GlobOptions = {}): RegExp {
  return pathExpression(glob, { dot: options.dot ?? true, slash: options.slash ?? false });
}

/** The expressions of the last globs of `matchesGlob`, by the options and the glob. A caller tests many paths with the same globs. */
const matchers = new Map<string, RegExp>();
const MAX_MATCHERS = 100;

/** This function tells if the relative path `path` with `/` matches `glob`. It throws the error of `globToRegExp`. */
export function matchesGlob(path: string, glob: string, options: GlobOptions = {}): boolean {
  const key = `${options.dot ?? true} ${options.slash ?? false} ${glob}`;
  let matcher = matchers.get(key);
  if (matcher === undefined) {
    matcher = globToRegExp(glob, options);
    if (matchers.size >= MAX_MATCHERS) matchers.clear();
    matchers.set(key, matcher);
  }
  return matcher.test(path);
}

/**
 * This function gives the part of a pattern before its first segment with a glob character. A walk for
 * the pattern starts in that folder. The last segment is not a part of the base, because it names files.
 */
export function globBase(glob: string): string {
  const segments = normalize(glob).split("/");
  const base: string[] = [];
  for (const segment of segments.slice(0, -1)) {
    if (isGlob(segment)) break;
    base.push(segment);
  }
  // The folder before the "*" of "/*.ts" is the top, and not the current folder
  return base.join("/") || (base.length > 0 ? "/" : "");
}
