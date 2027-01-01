/**
 * Walks of folders: the files of include and ignore globs, and each entry under a set of paths.
 * The functions use only `node:` modules. On request, each walk tells what it left out and why.
 */

import type { AbortOptions } from "./abort.ts";
import { lstatSync, readdirSync, statSync, type Dirent, type Stats } from "node:fs";
import { lstat, readdir, stat } from "node:fs/promises";
import { isAbsolute, join, posix, relative, resolve } from "node:path";
import { codeOf, isMissing, noEntry } from "./fs-errors.ts";
import { folderExpression, normalize } from "./glob-source.ts";
import { globBase, globToRegExp, isGlob } from "./glob.ts";
import { isInside, pathKey, toPosix } from "./paths.ts";
import { ReadAhead } from "./read-ahead.ts";
import { perform, runAsync, runSync } from "./steps.ts";

/** The names of the folders that `findFiles` does not enter by default. */
export const SKIPPED_FOLDERS: readonly string[] = ["node_modules", ".git"];

/** The kind of an entry from `lstat`. The value `other` is a socket, a device or a FIFO. */
export type EntryKind = "file" | "directory" | "symlink" | "other";

/**
 * The reasons why a walk left out a path.
 *
 * - `skipped`: the name of the folder is in the option `skip`, or `skipFolder` gives `true` for it. The walk did not enter the folder.
 * - `ignored`: an ignore pattern matches the path, or the path is in the option `exclude`. The walk did not enter an
 *   ignored folder that it found.
 * - `link`: `findFiles` gives no link that a wildcard finds, and no walk enters a link that it finds.
 * - `kind`: the entry has a kind that the function does not give. For example, a folder that a pattern of `findFiles`
 *   names, a socket, or a file in the place of the folder of a pattern.
 * - `missing`: no entry is at the path. A pattern names it, or another program removed it during the walk.
 * - `unreadable`: the system refused the read of the folder or of the path. The field `code` has the code of the error.
 */
export const LEFT_OUT_REASONS = ["skipped", "ignored", "link", "kind", "missing", "unreadable"] as const;

/** One reason why a walk left out a path. */
export type LeftOutReason = (typeof LEFT_OUT_REASONS)[number];

/**
 * One path that a walk left out. For a folder that the walk did not enter, the paths below it are not in the list. A folder
 * can be in the result and in the list: then the walk gives the folder, but not each entry below it.
 */
export interface LeftOut {
  /** The absolute path. */
  readonly path: string;
  readonly reason: LeftOutReason;
  /** The kind of the entry, or `null` when the walk does not know it. */
  readonly kind: EntryKind | null;
  /** The code of the error of the system, for example `EACCES`. Only the reason `unreadable` has it. */
  readonly code?: string;
}

/** The options of `findFiles`. */
export interface FindOptions {
  /** The folder of the include patterns. */
  readonly root: string;
  /**
   * The patterns of the result. A `..` is permitted before the first glob character, and a pattern with a later `..` is a `RangeError`.
   * A pattern with a `/` at its end matches only folders, so `findFiles` gives nothing for it.
   */
  readonly include: readonly string[];
  /** The patterns of the paths that the walk leaves out. They match a dot entry also when `dot` is `false`. */
  readonly ignore?: readonly string[] | undefined;
  /** The folder of the ignore patterns. The default is `root`. */
  readonly ignoreRoot?: string | undefined;
  /**
   * The names of the folders that the walk does not enter. The default is `SKIPPED_FOLDERS`. The walk always enters the
   * folder that a pattern names, for example `node_modules/a` of `node_modules/a/*.js`.
   */
  readonly skip?: readonly string[] | undefined;
  /**
   * This function gets the absolute path of each other folder that the walk finds and is about to enter or to give. With
   * `true`, the walk does not enter the folder and does not give it. Use it when a name is not sufficient, for example for
   * a folder that has its own `.git`.
   */
  readonly skipFolder?: ((path: string) => boolean) | undefined;
  /** The value `false` keeps the dot entries out of the wildcards. The default is `true`. */
  readonly dot?: boolean | undefined;
  /**
   * The walk calls this function one time for each path that it left out, after the walk and in the order of the paths.
   * An entry that no include pattern matches is not left out. With this function, a folder that is not readable does not
   * end the walk. Without it, the walk throws the error, because the caller has no other sign of the gap.
   */
  readonly onLeftOut?: ((leftOut: LeftOut) => void) | undefined;
}

/** The options of `findFilesAsync` and `findEntriesAsync`. */
export interface FindAsyncOptions extends FindOptions, AbortOptions {}

/**
 * This function gives the pattern with `/`, relative to `root`, in the form of the paths of a walk. Those paths have no `.`, no empty
 * segment and no `..` after a name. An absolute pattern becomes relative. The name of `root` can have a glob character, so the function
 * first removes `root` from a pattern that starts with it.
 * @throws RangeError for a `..` after the first glob character. The folder above a wildcard has no name that the walk can compare.
 */
function relativePattern(root: string, pattern: string): string {
  const full = normalize(pattern);
  const normalized = isAbsolute(full) ? withoutRoot(root, full) : full;
  const base = globBase(normalized);
  const rest = normalized.slice(base.length);
  if (!isGlob(rest)) {
    const name = isAbsolute(normalized) ? toPosix(relative(root, normalized)) : normalized;
    return name === "" ? "" : posix.normalize(name);
  }
  if (/(?:^|[/{,])\.\.(?:[/},]|$)/.test(rest)) throw new RangeError(`The pattern ${JSON.stringify(pattern)} has a ".." after a glob character. Write the path of the folder.`);
  const start = isAbsolute(normalized) ? toPosix(relative(root, base)) : posix.normalize(base).replace(/\/$/, "");
  const names = rest.split("/").filter((name) => name !== "" && name !== ".");
  const folders = start === "." || start === "" ? "" : `${start}/`;
  return `${folders}${names.join("/")}${rest.endsWith("/") ? "/" : ""}`;
}

/** This function removes `root` from the start of an absolute pattern with `/`. A pattern for another place does not change. */
function withoutRoot(root: string, pattern: string): string {
  const top = toPosix(root).replace(/\/$/, "");
  const clean = pattern.replace(/(?<=.)\/(?:\.?\/)+/g, "/");
  return pathKey(clean.slice(0, top.length)) === pathKey(top) && /^\/|^$/.test(clean.slice(top.length)) ? clean.slice(top.length + 1) : pattern;
}

/**
 * One request of a walk to the file system. A driver answers it with `node:fs` or with `node:fs/promises`. The request `ahead` has no
 * answer. It names the folders that the walk reads next, in this order, so the async driver reads some of them at one time.
 */
type Request =
  | { readonly op: "readdir"; readonly path: string }
  | { readonly op: "ahead"; readonly paths: readonly string[] }
  | { readonly op: "lstat"; readonly path: string }
  | { readonly op: "stat"; readonly path: string };

/** The steps of a walk. The generator yields each request and gets its answer. At the end, it gives the result. */
type Steps<T> = Generator<Request, T, unknown>;

/** The include globs of one walk that start in one folder. The walk visits the folder one time for all of them. */
interface Visit {
  readonly base: string;
  /** This function tells if a glob matches the path. */
  readonly matches: (path: string, kind: EntryKind) => boolean;
  /** This function tells if a path below the folder can have a match. The walk does not read each other folder. */
  readonly needed: (path: string) => boolean;
}

/** This function gives the visits of the include globs of a walk. */
function visitsOf(root: string, include: readonly string[], glob: { readonly dot: boolean }): Visit[] {
  const globs = include.map((pattern) => relativePattern(root, pattern)).filter(isGlob);
  const byBase = Map.groupBy(globs, (one) => resolve(root, globBase(one)));
  return Array.from(byBase, ([base, ones]) => {
    const folders = ones.map((one) => folderExpression(one, glob.dot));
    return {
      base,
      matches: matcherOf(root, ones.map((one) => globToRegExp(one, glob))),
      needed: (path) => {
        const name = toPosix(relative(root, path));
        return folders.some((one) => one.test(name));
      },
    };
  });
}

/** This function gives the test of a path against the expressions of some patterns. A pattern with a `/` at its end matches only a folder. */
function matcherOf(root: string, expressions: readonly RegExp[]): (path: string, kind: EntryKind) => boolean {
  return (path, kind) => {
    const name = toPosix(relative(root, path));
    return expressions.some((one) => one.test(name) || (kind === "directory" && one.test(`${name}/`)));
  };
}

/** The steps that read the folders of one walk. */
interface FolderReader {
  /** This step gives the entries of a folder. */
  readonly read: (path: string) => Steps<Dirent[]>;
  /** This step tells the driver which folders the walk reads next. */
  readonly ahead: (paths: readonly string[]) => Steps<void>;
}

/**
 * This function gives the steps that read the folders. The visits of two folders can meet when one folder is in the other. Only there, the
 * step keeps the entries, so the walk reads each folder one time.
 */
function folderReader(visits: readonly Visit[]): FolderReader {
  const shared = visits.filter(({ base }) => visits.some((other) => other.base !== base && isInside(other.base, base)));
  const kept = new Map<string, Dirent[]>();
  return {
    *read(path) {
      const entries = kept.get(path) ?? (yield* perform<Request, Dirent[]>({ op: "readdir", path }));
      if (shared.some(({ base }) => isInside(base, path))) kept.set(path, entries);
      return entries;
    },
    *ahead(paths) {
      const unread = paths.filter((path) => !kept.has(path));
      if (unread.length > 1) yield { op: "ahead", paths: unread };
    },
  };
}

/** This step gives the `lstat` result of a path, or `undefined` when no entry is at the path. */
const lstatOf = (path: string): Steps<Stats | undefined> => perform<Request, Stats | undefined>({ op: "lstat", path });

/** This step gives the `stat` result of a path, or `undefined` when the path does not exist. A link gives its target. */
const statOf = (path: string): Steps<Stats | undefined> => perform<Request, Stats | undefined>({ op: "stat", path });

/** This function answers a request with the sync functions of `node:fs`. */
function answerSync(request: Request): unknown {
  if (request.op === "ahead") return undefined;
  if (request.op === "readdir") return readdirSync(request.path, { withFileTypes: true });
  try {
    // With throwIfNoEntry, a missing path costs no exception
    return (request.op === "lstat" ? lstatSync : statSync)(request.path, { throwIfNoEntry: false });
  } catch (error) {
    return noEntry(error);
  }
}

/** This function does the steps of one walk with `node:fs/promises`. The answers are the same as the answers of `answerSync`. */
function walkAsync<T>(steps: Steps<T>, signal: AbortSignal | undefined): Promise<T> {
  const folders = new ReadAhead((path) => readdir(path, { withFileTypes: true }));
  const answer = async (request: Request): Promise<unknown> => {
    if (request.op === "ahead") return folders.plan(request.paths);
    if (request.op === "readdir") return folders.read(request.path);
    return (request.op === "lstat" ? lstat : stat)(request.path).catch(noEntry);
  };
  return runAsync(steps, answer, signal).finally(() => folders.stop());
}

/** The parts of the options that a walk uses: the root, the skipped names, the glob options and the ignore test. */
function prepare(options: FindOptions) {
  const root = resolve(options.root);
  const ignoreRoot = resolve(options.ignoreRoot ?? root);
  const glob = { dot: options.dot ?? true };
  // The option `dot` is about the files that the caller wants. A file that the caller ignores is not one of them, also with a dot
  const isIgnored = matcherOf(ignoreRoot, (options.ignore ?? []).map((pattern) => globToRegExp(relativePattern(ignoreRoot, pattern))));
  return { root, skip: new Set(options.skip ?? SKIPPED_FOLDERS), glob, isIgnored };
}

/** This function compares two names by their code units, as the default sort does. */
const byName = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** One entry that `findEntries` found. */
export interface FoundEntry {
  /** The absolute path. */
  readonly path: string;
  /** The kind from `lstat`: the value `other` is a socket, a device or a FIFO. */
  readonly kind: EntryKind;
}

/** This function gives the kind of an entry from the result of `lstat` or of `readdir`. */
function kindOf(entry: { isSymbolicLink(): boolean; isDirectory(): boolean; isFile(): boolean }): EntryKind {
  return entry.isSymbolicLink() ? "symlink" : entry.isDirectory() ? "directory" : entry.isFile() ? "file" : "other";
}

/** The two lists of one walk: the entries of the result, and the paths that the walk left out. */
class Findings {
  readonly found = new Map<string, FoundEntry>();
  readonly #leftOut = new Map<string, LeftOut>();
  readonly #onLeftOut: FindOptions["onLeftOut"];

  constructor(onLeftOut: FindOptions["onLeftOut"]) {
    this.#onLeftOut = onLeftOut;
  }

  /** This field tells if the caller asks for the list of the paths that the walk left out. */
  get reports(): boolean {
    return this.#onLeftOut !== undefined;
  }

  add(path: string, kind: EntryKind): void {
    this.found.set(path, { path, kind });
  }

  leave(path: string, reason: LeftOutReason, kind: EntryKind | null, code?: string): void {
    if (!this.#leftOut.has(path)) this.#leftOut.set(path, code === undefined ? { path, reason, kind } : { path, reason, kind, code });
  }

  /** This method records a refused read. It throws the error when the caller does not ask for the list. */
  refused(path: string, kind: EntryKind | null, error: unknown): void {
    const code = codeOf(error);
    if (!this.reports || code === "") throw error;
    // A refused read is a fault. It replaces the reason of a different pattern, for example a skipped name
    this.#leftOut.delete(path);
    this.leave(path, "unreadable", kind, code);
  }

  /** This method tells the caller what the walk left out, and gives the entries in the order of their paths. */
  finish(): FoundEntry[] {
    if (this.#onLeftOut !== undefined) {
      // A second pattern can find an entry that the first one left out. A folder in the result stays in the list, because
      // the walk did not read its contents.
      const list = [...this.#leftOut.values()].filter((one) => one.kind === "directory" || one.kind === null || !this.found.has(one.path));
      for (const one of list.sort((a, b) => byName(a.path, b.path))) this.#onLeftOut(one);
    }
    return [...this.found.values()].sort((a, b) => byName(a.path, b.path));
  }
}

/**
 * This step adds the entry that a pattern names. An `optional` name is also a glob, so its absence is not a gap. With `folder`, the name
 * has a `/` at its end, so a file is not its entry.
 */
function* findNamed(path: string, { optional, folder }: { readonly optional: boolean; readonly folder: boolean }, filesOnly: boolean, findings: Findings): Steps<void> {
  let own: Stats | undefined;
  let target: Stats | undefined;
  try {
    own = yield* lstatOf(path);
    target = filesOnly && own?.isSymbolicLink() ? yield* statOf(path) : own;
  } catch (error) {
    if (!optional) findings.refused(path, own ? kindOf(own) : null, error);
    return;
  }
  const fits = folder ? !filesOnly && own?.isDirectory() === true : !filesOnly || target?.isFile() === true;
  if (own && fits) findings.add(path, filesOnly ? "file" : kindOf(own));
  else if (optional) return;
  else if (own) findings.leave(path, target ? "kind" : "link", kindOf(own));
  else findings.leave(path, "missing", null);
}

/**
 * The steps of each walk with patterns. With `filesOnly`, the result has only files, and a link that a pattern names
 * counts as its target. The two forms share the walk, so the same options give the same files.
 */
function* findSteps(options: FindOptions, filesOnly: boolean): Steps<FoundEntry[]> {
  const { root, skip, glob, isIgnored } = prepare(options);
  const findings = new Findings(options.onLeftOut);

  for (const pattern of options.include) {
    const normalized = relativePattern(root, pattern);
    const wild = isGlob(normalized);
    // The name of a file can have a bracket or a brace. A "*" or a "?" is always a wildcard.
    if (!/[*?]/.test(normalized)) yield* findNamed(resolve(root, normalized), { optional: wild, folder: normalized.endsWith("/") }, filesOnly, findings);
  }
  const visits = visitsOf(root, options.include, glob);
  const folders = folderReader(visits);
  for (const { base, matches, needed } of visits) {
    /** This step records a link that is not in the result, when a pattern matches it or when it hides a folder of a pattern. */
    function* leaveLink(path: string): Steps<void> {
      if (!findings.reports) return;
      try {
        if (matches(path, "symlink") || (needed(path) && (yield* statOf(path))?.isDirectory())) findings.leave(path, "link", "symlink");
      } catch (error) {
        findings.refused(path, "symlink", error);
      }
    }

    function* visit(folder: string): Steps<void> {
      let entries: Dirent[];
      try {
        entries = yield* folders.read(folder);
      } catch (error) {
        // A folder that went away during the walk has no entries
        if (isMissing(error)) findings.leave(folder, "missing", null);
        else findings.refused(folder, "directory", error);
        return;
      }
      const enter: string[] = [];
      for (const entry of entries) {
        const path = join(folder, entry.name);
        const kind = kindOf(entry);
        if (kind === "directory") {
          const enters = needed(path);
          const matched = !filesOnly && matches(path, kind);
          // No pattern can match this folder or an entry below it, so the walk leaves out nothing here
          if (!enters && !matched) continue;
          if (skip.has(entry.name)) findings.leave(path, "skipped", kind);
          else if (isIgnored(path, kind)) findings.leave(path, "ignored", kind);
          // The function can read the folder, so it gets only a folder that no other option leaves out
          else if (options.skipFolder?.(path) === true) findings.leave(path, "skipped", kind);
          else {
            if (matched) findings.add(path, kind);
            if (enters) enter.push(path);
          }
        } else if (!matches(path, kind)) {
          if (kind === "symlink") yield* leaveLink(path);
        } else if (isIgnored(path, kind)) findings.leave(path, "ignored", kind);
        else if (!filesOnly || kind === "file") findings.add(path, kind);
        else findings.leave(path, kind === "symlink" ? "link" : "kind", kind);
      }
      yield* folders.ahead(enter);
      for (const path of enter) yield* visit(path);
    }

    // The pattern names its base folder, so the walk enters it: also a link, a skipped name and an ignored folder
    let own: Stats | undefined;
    let target: Stats | undefined;
    try {
      own = yield* lstatOf(base);
      target = own?.isSymbolicLink() ? yield* statOf(base) : own;
    } catch (error) {
      findings.refused(base, null, error);
      continue;
    }
    if (!own) findings.leave(base, "missing", null);
    else if (!target) findings.leave(base, "link", kindOf(own));
    else if (!target.isDirectory()) findings.leave(base, "kind", kindOf(own));
    else {
      if (!filesOnly && base !== root && matches(base, "directory")) {
        // The base folder of "x/**" is "x": it is an entry of the walk, as each folder under it
        if (isIgnored(base, "directory")) findings.leave(base, "ignored", kindOf(own));
        else findings.add(base, kindOf(own));
      }
      yield* visit(base);
    }
  }
  return findings.finish();
}

/** This function gives the paths of the entries. */
const pathsOf = (entries: readonly FoundEntry[]): string[] => entries.map((entry) => entry.path);

/**
 * This function finds the files that match an include pattern and no ignore pattern. A pattern with
 * no glob character is a file name, and the ignore patterns do not apply to it. A pattern with a
 * bracket or a brace is also a file name when that file exists. The result has absolute paths, in
 * sorted order, with no duplicates. It has the files of `findEntries` with the same options, and
 * each link to a file that a pattern names. `onLeftOut` tells what the walk left out.
 */
export function findFiles(options: FindOptions): string[] {
  return pathsOf(runSync(findSteps(options, true), answerSync));
}

/**
 * This function gives the result of `findFiles` with the functions of `node:fs/promises`. The walk
 * does not block the event loop, and it reads up to 16 folders at one time. The option `signal` stops it.
 */
export async function findFilesAsync(options: FindAsyncOptions): Promise<string[]> {
  return pathsOf(await walkAsync(findSteps(options, true), options.signal));
}

/**
 * This function finds the entries of each kind that match an include pattern and no ignore pattern.
 * A folder that an ignore pattern matches, alone or with a `/` after it, is not entered. Thus `x/**`
 * gives the folder `x`, and an ignore `x/**` leaves out `x` and its contents. A pattern with no glob
 * character is a path, and the ignore patterns do not apply to it.
 *
 * The walk always enters the folder that a pattern names, for example `x` of `x/**`. It does not
 * follow a link that it finds. The result is sorted by path, with no duplicates. `onLeftOut` tells
 * what the walk left out.
 */
export function findEntries(options: FindOptions): FoundEntry[] {
  return runSync(findSteps(options, false), answerSync);
}

/**
 * This function gives the result of `findEntries` with the functions of `node:fs/promises`. The walk
 * does not block the event loop, and it reads up to 16 folders at one time. The option `signal` stops it.
 */
export function findEntriesAsync(options: FindAsyncOptions): Promise<FoundEntry[]> {
  return walkAsync(findSteps(options, false), options.signal);
}

/** One entry of a walk. */
export interface WalkEntry {
  /** The name relative to the base of the walk, with `/`. */
  readonly name: string;
  /** The absolute path. */
  readonly path: string;
  /** The value `other` is a socket, a device or a FIFO. */
  readonly kind: EntryKind;
  /** The result of `lstat`: a link has the stats of the link, not of its target. */
  readonly stats: Stats;
}

/** The options of `walk`. */
export interface WalkOptions {
  /** The paths that the walk leaves out, with their contents. A relative path is relative to `base`. */
  readonly exclude?: ReadonlySet<string> | undefined;
  /**
   * This function gets the absolute path of each folder that the walk finds below the names. With `true`, the walk leaves
   * out the folder with its contents, for example each `node_modules`. The walk always enters a folder of the names.
   */
  readonly skipFolder?: ((path: string) => boolean) | undefined;
  /**
   * The walk calls this function for each path that it leaves out, at that time. With this function, a folder that is not
   * readable and a name that does not exist do not end the walk. Without it, the walk throws the error.
   */
  readonly onLeftOut?: ((leftOut: LeftOut) => void) | undefined;
  /** The walk ends when this signal aborts, and it throws the reason of the signal. */
  readonly signal?: AbortSignal | undefined;
}

/**
 * This function gives each entry at and under the names, relative to `base`, depth first. A folder
 * comes before its contents, and the contents come in the order of their names. The walk does not
 * follow a symbolic link, and it gives each path one time, also for the names `a`, `./a` and `a/`. A
 * name that does not exist makes the walk throw the error of `lstat` (`ENOENT`). An entry that goes
 * away during the walk is left out. The name of an entry has no `.` and no empty segment, and the name
 * of `base` itself is `.`. Each name is below `base`, so `/a` is the same as `a`.
 */
export async function* walk(base: string, names: readonly string[], options: WalkOptions = {}): AsyncGenerator<WalkEntry> {
  const exclude = new Set(Array.from(options.exclude ?? [], (path) => resolve(base, path)));
  const { onLeftOut, signal } = options;
  const seen = new Set<string>();

  /** This function records a failed read. It throws the error when it is a gap and the caller does not ask for the list. */
  const failed = (path: string, kind: EntryKind | null, error: unknown, named: boolean): void => {
    const code = codeOf(error);
    const gone = isMissing(error);
    if (code === "" || (onLeftOut === undefined && (named || !gone))) throw error;
    onLeftOut?.(gone ? { path, reason: "missing", kind: null } : { path, reason: "unreadable", kind, code });
  };

  const pathOf = (name: string): string => resolve(base, ...name.split("/"));
  const own = new Set(names.map(pathOf));

  async function* visit(path: string, name: string, named: boolean): AsyncGenerator<WalkEntry> {
    signal?.throwIfAborted();
    if (seen.has(path)) return;
    seen.add(path);
    if (exclude.has(path)) {
      onLeftOut?.({ path, reason: "ignored", kind: await lstat(path).then(kindOf, () => null) });
      return;
    }
    let stats: Stats;
    try {
      stats = await lstat(path);
    } catch (error) {
      return failed(path, null, error, named);
    }
    const kind = kindOf(stats);
    // A folder below one name can be another name, and the walk enters each folder of the names
    if (kind === "directory" && !own.has(path) && options.skipFolder?.(path) === true) {
      onLeftOut?.({ path, reason: "skipped", kind });
      return;
    }
    yield { name, path, kind, stats };
    if (kind !== "directory") return;
    let children: string[];
    try {
      children = await readdir(path);
    } catch (error) {
      return failed(path, kind, error, false);
    }
    for (const child of children.sort(byName)) yield* visit(join(path, child), name === "." ? child : `${name}/${child}`, false);
  }

  for (const name of names) yield* visit(pathOf(name), posix.normalize(`./${toPosix(name)}`).replace(/(?<=.)\/$/, ""), true);
}
