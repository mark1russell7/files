/**
 * The check of the paths and the links of an archive before a program writes the entries to a folder.
 *
 * The check uses only the texts of the entries. It reads no disk, and it assumes that the folder is empty at the start.
 */

import { nameKey } from "./paths.ts";
import type { TarEntryKind } from "./tar.ts";

/** The fields of an entry that the check reads. An `ArchiveEntry` and a `TarEntryInfo` have them. */
export interface EscapeEntry {
  readonly name: string;
  readonly kind: TarEntryKind;
  /** The target of a symbolic link or a hard link. The check reports a link with no target. */
  readonly linkTarget?: string | null | undefined;
}

/**
 * The reasons why an entry does not stay inside the folder.
 *
 * - `zero-byte`: the name or the target has a zero byte. The system reads only the text before it.
 * - `absolute`: the name or the target starts at a root or has a drive letter.
 * - `parent`: the name has a `..` segment.
 * - `base`: an entry that is not a folder has the path of the folder itself.
 * - `no-target`: a link has no known target.
 * - `target`: the target of a link is out of the folder.
 * - `through-link`: the place of a link depends on a different symbolic link. A symbolic link is below that link, a target
 *   has a `..` after it, or a hard link names it or a path through it.
 */
export const ESCAPE_REASONS = ["zero-byte", "absolute", "parent", "base", "no-target", "target", "through-link"] as const;

/** One reason of `ESCAPE_REASONS`. */
export type EscapeReason = (typeof ESCAPE_REASONS)[number];

/** One entry that does not stay inside the folder. */
export interface ArchiveEscape<Entry extends EscapeEntry = EscapeEntry> {
  readonly entry: Entry;
  readonly reason: EscapeReason;
  /** The cause, in one sentence. */
  readonly message: string;
}

/** The rules of one family of systems for a path. */
interface Rules {
  readonly separator: RegExp;
  readonly root: RegExp;
  /** A segment that goes to the parent folder. */
  readonly up: RegExp;
  /** A segment that stays in its folder. */
  readonly here: RegExp;
  /** The key of a segment. Two names of one file have the same key on each system of the family. */
  key(segment: string): string;
}

/** This function removes the differences that a file system can ignore: the case, the Unicode form and the invisible characters. */
function fold(segment: string): string {
  return segment
    .replace(/\p{Default_Ignorable_Code_Point}/gu, "")
    .normalize("NFKD")
    .toUpperCase()
    .normalize("NFKD")
    .toLowerCase();
}

const POSIX: Rules = { separator: /\//, root: /^\//, up: /^\.\.$/, here: /^\.?$/, key: fold };
/** Windows ignores the dots and the spaces at the end of a name, and a colon starts the name of a stream. */
const WINDOWS: Rules = {
  separator: /[\\/]/,
  root: /^(?:[\\/]|[A-Za-z]:)/,
  up: /^\.\.[. ]*$/,
  here: /^[. ]*$/,
  key: (segment) => nameKey(fold(segment.split(":", 1)[0]!)),
};

/** One folder or link on the paths of the symbolic links. */
interface Place {
  readonly below: Map<string, Place>;
  link: boolean;
}

const newPlace = (): Place => ({ below: new Map(), link: false });

/** The reason and the message of one entry. */
type Finding = readonly [EscapeReason, string];

/** This function gives the segments of a path, with no segment that stays in its folder. */
function segmentsOf(path: string, rules: Rules): string[] {
  return path.split(rules.separator).filter((segment) => rules.up.test(segment) || !rules.here.test(segment));
}

/** This function gives the tree of the paths of all symbolic links. */
function linkTree(entries: Iterable<EscapeEntry>, rules: Rules): Place {
  const root = newPlace();
  for (const entry of entries) {
    if (entry.kind !== "symlink") continue;
    let place = root;
    for (const segment of segmentsOf(entry.name, rules)) {
      const key = rules.key(segment);
      let next = place.below.get(key);
      if (next === undefined) place.below.set(key, (next = newPlace()));
      place = next;
    }
    place.link = true;
  }
  return root;
}

/** This function follows `target` from the folder `from`. It tells if the path goes out, and if it touches a symbolic link. */
function follow(root: Place, from: readonly string[], target: readonly string[], rules: Rules): "out" | "up-after-link" | "link" | "inside" {
  const places: Array<Place | undefined> = [root];
  let linked = false;
  for (const segment of [...from, ...target]) {
    if (rules.up.test(segment)) {
      if (linked) return "up-after-link";
      if (places.length === 1) return "out";
      places.pop();
    } else {
      const next = places.at(-1)?.below.get(rules.key(segment));
      places.push(next);
      if (next?.link === true) linked = true;
    }
  }
  return linked ? "link" : "inside";
}

/** This function examines the target of a link. `folder` has the segments of the folder of the link. */
function examineLink(entry: EscapeEntry, folder: readonly string[], root: Place, rules: Rules): Finding | null {
  const target = entry.linkTarget;
  if (target === undefined || target === null || target === "") return ["no-target", "The link has no known target."];
  if (target.includes("\0")) return ["zero-byte", "The target of the link has a zero byte."];
  if (rules.root.test(target)) return ["absolute", "The target of the link is an absolute path."];
  const hard = entry.kind === "hardlink";
  // Such a link is at a different place on the disk, so the tree of the links does not have its real path
  if (!hard && follow(root, [], folder, rules) === "link") return ["through-link", "The path of the link goes through a symbolic link of the archive."];
  // The target of a hard link is a path of the archive, and the target of a symbolic link starts in the folder of the link
  const end = follow(root, hard ? [] : folder, segmentsOf(target, rules), rules);
  if (end === "out") return ["target", "The target of the link is out of the folder."];
  if (end === "up-after-link") return ["through-link", "The target of the link has a `..` after a symbolic link of the archive."];
  return hard && end === "link" ? ["through-link", "The target of the hard link is a symbolic link of the archive, or goes through one."] : null;
}

/** This function examines one entry with the rules of one family of systems. */
function examine(entry: EscapeEntry, root: Place, rules: Rules): Finding | null {
  if (entry.name.includes("\0")) return ["zero-byte", "The name has a zero byte."];
  if (rules.root.test(entry.name)) return ["absolute", "The name is an absolute path."];
  const segments = segmentsOf(entry.name, rules);
  if (segments.some((segment) => rules.up.test(segment))) return ["parent", "The name has a `..` segment."];
  if (segments.length === 0 && entry.kind !== "directory") return ["base", "The name is the path of the folder itself."];
  return entry.kind === "symlink" || entry.kind === "hardlink" ? examineLink(entry, segments.slice(0, -1), root, rules) : null;
}

/**
 * This function decides if a set of entries stays inside the folder of an extraction. It gives each entry that does not
 * stay inside, in the order of the entries, with the reason. An empty list tells that the set stays inside.
 *
 * Give all the entries of the archive in one call: a link changes the place of the entries below it. Use this function
 * in place of `isInside`, which knows no links.
 *
 * - The result holds for each order of the entries, and for file systems that ignore the case.
 * - The check applies the path rules of Windows and of the other systems. Thus `C:a` and `a\..\b` are in the list on
 *   each system.
 * - A file can go through a symbolic link of the archive, because each link that goes out is in the list.
 * - The check is strict for a link that depends on a different link (`through-link`): such a set can be harmless.
 * - The folder must be empty at the start. The check does not know the links that a folder already has, nor the short
 *   names of Windows (`PROGRA~1`).
 * - The check does not examine what an entry is. A program that writes an entry with the kind `other` can make a device.
 */
export function findEscapes<Entry extends EscapeEntry>(entries: readonly Entry[]): Array<ArchiveEscape<Entry>> {
  const trees = [POSIX, WINDOWS].map((rules) => [linkTree(entries, rules), rules] as const);
  const escapes: Array<ArchiveEscape<Entry>> = [];
  for (const entry of entries) {
    for (const [root, rules] of trees) {
      const finding = examine(entry, root, rules);
      if (finding === null) continue;
      escapes.push({ entry, reason: finding[0], message: finding[1] });
      break;
    }
  }
  return escapes;
}
