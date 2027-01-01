/**
 * The compiler of the globs: a pattern to the source of a regular expression for a path, or for the folders above the paths.
 * The file `glob.ts` tells the syntax.
 *
 * 1. `expandGroups` replaces each group by its alternatives. Thus a group has the same meaning as its alternatives, also when an
 *    alternative ends with a `/` or has a `**`. A group of plain names stays, because its place cannot change its meaning.
 * 2. `segmentsOf` reads each pattern into its segments.
 * 3. `patternSource` and `folderSource` join the segments.
 */

import { GroupNames, nearest, setEnd, setSource, starred } from "./wildcards.ts";

/** The options of the compiler, with each default filled in. */
export interface SourceOptions {
  readonly dot: boolean;
  readonly slash: boolean;
}

/** The limit of the patterns that the groups of one glob give. Each group multiplies the count, so a short glob can ask for millions. */
export const MAX_PATTERNS = 4096;

/** The limit of the groups that are in one another. The time to expand them grows with the square of their count. */
const MAX_DEPTH = 100;

/** The characters of a regular expression that a glob character escapes. */
const SPECIAL = new Set([..."\\^$.|+()[]{}"]);

/** This function gives the pattern with `/` and with no leading `./`. */
export function normalize(glob: string): string {
  return glob.replaceAll("\\", "/").replace(/^(?:\.\/+)+/, "");
}

/** A group of a pattern: the index of its `{`, the index of its `}`, and its alternatives. */
interface Group {
  readonly open: number;
  readonly close: number;
  readonly alternatives: readonly string[];
}

/**
 * This function gives the index of the `}` of each `{` that has one.
 * @throws RangeError when a group is in more than `MAX_DEPTH` groups.
 */
function closingBraces(glob: string): Map<number, number> {
  const closes = new Map<number, number>();
  if (!glob.includes("{")) return closes;
  const open: number[] = [];
  for (let index = 0; index < glob.length; index++) {
    if (glob[index] === "{") open.push(index);
    const from = glob[index] === "}" ? open.pop() : undefined;
    if (from === undefined) continue;
    if (open.length >= MAX_DEPTH) throw new RangeError(`The groups of a glob have more than ${MAX_DEPTH} levels: ${glob.slice(0, 80)}`);
    closes.set(from, index);
  }
  return closes;
}

/** This function gives the alternatives of a group. A comma in a nested group does not divide them. */
function alternativesOf(body: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let index = 0; index < body.length; index++) {
    if (body[index] === "{") depth++;
    if (body[index] === "}") depth--;
    if (body[index] === "," && depth === 0) {
      parts.push(body.slice(start, index));
      start = index + 1;
    }
  }
  parts.push(body.slice(start));
  return parts;
}

/**
 * This function tells if a group can stay in the pattern. Each alternative is then a part of a name. A text between two stars must have a
 * fixed length (`starred`), and the time of a match must not multiply with each group. One of these is true:
 *
 * - The alternatives have one length, so only one of them can match at a place.
 * - No star and no group comes after the group in its segment.
 * - A star comes just after the group, and no star comes before it in its segment (`shortest`).
 */
function staysInPlace(glob: string, group: Group, slash: boolean): boolean {
  const { alternatives } = group;
  if (glob.includes("[") || !alternatives.every((one) => one !== "." && /^[^*?{}/]+$/.test(one))) return false;
  if (alternatives.every((one) => one.length === alternatives[0]!.length)) return true;
  const rest = glob.slice(group.close + 1);
  const end = slash ? -1 : rest.indexOf("/");
  if (!/[*{]/.test(end === -1 ? rest : rest.slice(0, end))) return true;
  const start = slash ? 0 : glob.lastIndexOf("/", group.open) + 1;
  return rest.startsWith("*") && !glob.slice(start, group.open).includes("*");
}

/**
 * This function leaves out each alternative that starts with another one. Before a star, the shorter one matches the same names. Then only
 * one alternative can match at a place.
 */
function shortest(alternatives: readonly string[]): string[] {
  const kept: string[] = [];
  for (const one of [...alternatives].sort()) if (kept.length === 0 || !one.startsWith(kept.at(-1)!)) kept.push(one);
  return kept;
}

/** This function gives the first group from `from` that does not stay in the pattern. A `{` in a set is a character of the set. */
function nextGroup(glob: string, from: number, slash: boolean): Group | undefined {
  const closes = closingBraces(glob);
  for (let index = from; index < glob.length; index++) {
    if (glob[index] === "[") index = Math.max(index, setEnd(glob, index));
    const close = glob[index] === "{" ? closes.get(index) : undefined;
    if (close === undefined) continue;
    const group = { open: index, close, alternatives: alternativesOf(glob.slice(index + 1, close)) };
    if (!staysInPlace(glob, group, slash)) return group;
    index = close;
  }
  return undefined;
}

/**
 * This function gives the patterns that `glob` stands for. Each pattern has only the groups that `staysInPlace` accepts.
 * @throws RangeError when the groups give more than `MAX_PATTERNS` patterns.
 */
function expandGroups(glob: string, slash: boolean): string[] {
  if (!glob.includes("{")) return [normalize(glob)];
  const done: string[] = [];
  const waiting = [{ pattern: normalize(glob), from: 0 }];
  for (let next = waiting.pop(); next !== undefined; next = waiting.pop()) {
    const { pattern, from } = next;
    const group = nextGroup(pattern, from, slash);
    if (group === undefined) {
      done.push(normalize(pattern));
      continue;
    }
    // Each pattern that waits gives one pattern or more, so the walk stops before it makes them
    if (done.length + waiting.length + group.alternatives.length > MAX_PATTERNS) throw new RangeError(`The groups of a glob give more than ${MAX_PATTERNS} patterns: ${glob.slice(0, 80)}`);
    const start = pattern.slice(0, group.open);
    const rest = pattern.slice(group.close + 1);
    for (const one of group.alternatives) waiting.push({ pattern: start + one + rest, from: group.open });
  }
  return done;
}

/** One segment of a pattern: the value `null` is a `**`. Else it has the texts of the segment, with a star between each two of them. */
type Segment = readonly string[] | null;

/** This function gives the source of one plain character. */
const escaped = (char: string): string => (SPECIAL.has(char) ? `\\${char}` : char);

/** This function reads a pattern of `expandGroups` into its segments. With the option `slash`, the pattern is one segment. */
function segmentsOf(glob: string, { dot, slash }: SourceOptions): Segment[] {
  // A wildcard at the start of a segment does not match a leading "." when `dot` is false
  const guard = dot ? "" : "(?!\\.)";
  // A wildcard that crosses a "/" does not match the "." of the next segment when `dot` is false
  const step = slash && !dot ? "(?!/\\.)" : "";
  const segments: Segment[] = [];
  const closes = closingBraces(glob);
  let texts = [""];
  let first = 0;
  const add = (source: string): void => void (texts[texts.length - 1] += source);
  for (let index = 0; index <= glob.length; index++) {
    const char = glob.charAt(index);
    if (index === glob.length || (char === "/" && !slash)) {
      const segment = slash ? "" : glob.slice(first, index);
      // No name is empty. Thus the `*` of `a/*` has one character or more, and the pattern does not match `a/`
      segments.push(segment === "**" ? null : /^\*+$/.test(segment) ? [`${guard}[^/]`, ""] : texts);
      texts = [""];
      first = index + 1;
      continue;
    }
    const start = index === 0 || glob.charAt(index - 1) === "/" ? guard : "";
    if (char === "*") {
      add(start);
      texts.push("");
      while (glob.charAt(index + 1) === "*") index++;
      continue;
    }
    if (char === "?") {
      add(`${start}${step}${slash ? "[^]" : "[^/]"}`);
      continue;
    }
    const close = char === "[" ? setEnd(glob, index) : -1;
    if (close !== -1) {
      // A set matches "/" only with the option `slash`
      add(`${start}${slash ? step : "(?!/)"}${setSource(glob, index, close)}`);
      index = close;
      continue;
    }
    const end = char === "{" ? closes.get(index) : undefined;
    if (end !== undefined) {
      const all = alternativesOf(glob.slice(index + 1, end));
      add(`(?:${(glob.charAt(end + 1) === "*" ? shortest(all) : [...new Set(all)])
          .map((one) => Array.from(one, escaped).join(""))
          .join("|")})`);
      index = end;
      continue;
    }
    add(escaped(char));
  }
  return segments;
}

/** The source of one segment of a `**`. */
const anySegment = (dot: boolean): string => `${dot ? "" : "(?!\\.)"}[^/]+`;

/** This function gives the source of one segment, or of the full pattern with the option `slash`. */
function segmentSource(names: GroupNames, texts: readonly string[], { dot, slash }: SourceOptions): string {
  const one = slash ? (dot ? "[^]" : "(?:(?!/\\.)[^])") : "[^/]";
  return starred(names, one, texts);
}

/** This function gives the source of the paths that a pattern of `expandGroups` matches. */
function patternSource(names: GroupNames, glob: string, options: SourceOptions): string {
  const { dot } = options;
  const any = anySegment(dot);
  // Some `**` one after the other have the meaning of one
  const segments = segmentsOf(glob, options).filter((segment, index, all) => segment !== null || all[index - 1] !== null);
  const deepEnd = segments.at(-1) === null;
  const blocks: string[][] = [[]];
  for (const segment of deepEnd ? segments.slice(0, -1) : segments) {
    if (segment === null) blocks.push([]);
    else blocks.at(-1)!.push(segmentSource(names, segment, options));
  }
  const sources = blocks.map((block, index) => block.join("/") + (index < blocks.length - 1 && block.length > 0 ? "/" : ""));
  const folder = `(?:${any}/)`;
  if (!deepEnd) return starred(names, folder, sources);
  const [first = "", ...rest] = sources;
  // "**" matches each path, and "/**" matches each path from the top
  if (first === "" && rest.length === 0) return (segments.length === 1 ? "" : "/") + (dot ? "[^]*" : `(?:${any}(?:/${any})*)?`);
  // "a/**" matches "a" and each path below it, so a "/" or the end comes after the last block. The `**` at the end takes the rest.
  const last = rest.length - 1;
  const deep = rest.map((block, index) => nearest(names, folder, index === last ? `${block}(?![^/])` : block)).join("");
  return first + (rest.length === 0 ? "(?![^/])" : deep) + (dot ? "[^]*" : `(?:/(?:${any})?)*`);
}

/**
 * This function gives the source of the relative paths of the folders that can have a match of a pattern of `expandGroups` below them.
 * A walk does not read each other folder.
 */
function folderSource(names: GroupNames, glob: string, dot: boolean): string {
  const options: SourceOptions = { dot, slash: false };
  const segments = segmentsOf(glob, options);
  const deep = segments.indexOf(null);
  // A `**` goes into a dot folder when `dot` is true, or when a later segment can name that folder
  const hidden = dot || /\/[.{]/.test(glob);
  const any = anySegment(dot);
  const below = hidden ? "(?:/[^]*)?" : `(?:/${any})*`;
  if (deep === 0) return hidden ? "[^]*" : any + below;
  let out = deep === -1 ? "" : below;
  for (let index = (deep === -1 ? segments.length - 1 : deep) - 1; index >= 0; index--) {
    const source = segmentSource(names, segments[index]!, options) + out;
    out = index === 0 ? source : `(?:/${source})?`;
  }
  return out;
}

/** This function gives an expression that matches one of the sources from start to end. With the flag `u`, one `?` matches one code point. */
function anyOf(sources: readonly string[]): RegExp {
  return new RegExp(`^${sources.length === 1 ? sources[0]! : `(?:${sources.join("|")})`}$`, "u");
}

/** This function gives the expression of the paths that `glob` matches. */
export function pathExpression(glob: string, options: SourceOptions): RegExp {
  const names = new GroupNames();
  return anyOf(expandGroups(glob, options.slash).map((one) => patternSource(names, one, options)));
}

/** This function gives the expression of the folders that can have a match of `glob` below them. A path is relative and has a `/` between two names. */
export function folderExpression(glob: string, dot: boolean): RegExp {
  const names = new GroupNames();
  return anyOf(expandGroups(glob, false).map((one) => folderSource(names, one, dot)));
}
