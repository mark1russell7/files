/**
 * Paths: the home folder, a path inside a folder, `/` separators, keys for a comparison and the nearest file of a name.
 * The functions use only `node:` modules.
 */

import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, posix, resolve, sep, win32 } from "node:path";

/**
 * This function replaces a leading `~` with the home folder: `~` becomes `home`, and `~/a` or `~\a`
 * becomes `home/a`. The function does not change other paths, for example `~user/a`.
 */
export function expandHome(path: string, home: string = homedir()): string {
  if (path === "~") return home;
  if (path.startsWith("~/") || path.startsWith("~\\")) return join(home, path.slice(2));
  return path;
}

/** This function gives the absolute path of `path` against `base`, after `expandHome`. */
export function resolvePath(path: string, base: string, home: string = homedir()): string {
  return resolve(base, expandHome(path, home));
}

/**
 * The system of the host. A page that bundles this package has no `process`, and there the rules of posix apply.
 */
const HOST: NodeJS.Platform = globalThis.process?.platform ?? "linux";

/** The path rules of a platform: `win32` for Windows, `posix` for the other systems. */
function rulesOf(platform: NodeJS.Platform): typeof posix {
  return platform === "win32" ? win32 : posix;
}

/**
 * This function removes the long-path prefix of Windows, with each form of its separators. `\\?\C:\a` becomes `C:\a`, and
 * `\\?\UNC\server\share` becomes `\\server\share`. On the other systems, the path does not change.
 */
function withoutLongPrefix(path: string, platform: NodeJS.Platform): string {
  if (platform !== "win32") return path;
  return path.replace(/^[\\/]{2}\?[\\/]UNC[\\/]/iu, "\\\\").replace(/^[\\/]{2}\?[\\/]/u, "");
}

/**
 * This function gives the path of `path` relative to `folder`, with `/` separators. For `folder` itself, it gives an empty
 * text. For a path outside `folder`, it gives `undefined`, so compare the result with `undefined`. The two paths are absolute.
 *
 * The rules of `platform` apply, as in `isInside`. The result keeps the case of `path`. A name can start with two dots:
 * `..x` in `folder` is inside. The function reads no disk, so it does not follow a link. `isInside` tells the safe use.
 */
export function pathInside(folder: string, path: string, platform: NodeJS.Platform = HOST): string | undefined {
  const rules = rulesOf(platform);
  const from = withoutLongPrefix(folder, platform);
  const to = withoutLongPrefix(path, platform);
  // The posix rules know no system without the case of the letters. Lower case can change the length of a name, so the names give the result
  const rel = platform === "darwin" ? rules.relative(from.toLowerCase(), to.toLowerCase()) : rules.relative(from, to);
  if (rules.isAbsolute(rel) || rel === ".." || rel.startsWith(`..${rules.sep}`)) return undefined;
  if (platform !== "darwin" || rel === "") return toPosix(rel, rules.sep);
  return rules.resolve(to).split("/").slice(-rel.split("/").length).join("/");
}

/**
 * This function tells if `path` is `folder` or a path in `folder`. The two paths are absolute.
 * The rules of `platform` apply, also on a host of another system. The default is the system of the host, and posix outside Node.js.
 * On Windows, the case of the letters, the separator (`\` or `/`) and the long-path prefix `\\?\` are not significant. On macOS, the
 * case of the letters is not significant.
 *
 * The function resolves `.` and `..`, and it reads no disk. Thus a link in `folder` can go to a place outside. For a path that a user
 * gives, first take the `realpath` of `folder` and of the parent folder of `path`.
 */
export function isInside(folder: string, path: string, platform: NodeJS.Platform = HOST): boolean {
  return pathInside(folder, path, platform) !== undefined;
}

/**
 * This function tells if the two absolute paths name the same file or folder. Two paths are the same when their keys from `pathKey` are
 * equal after the function resolves `.` and `..`. Thus a separator at the end is not significant.
 */
export function samePath(left: string, right: string, platform: NodeJS.Platform = HOST): boolean {
  const { resolve: absolute } = rulesOf(platform);
  const [one, two] = [left, right].map((path) => pathKey(absolute(withoutLongPrefix(path, platform)), platform));
  return one === two;
}

/**
 * This function replaces each `separator` with `/`. The default is the separator of the system. On
 * Windows, `a\b` becomes `a/b`. On the other systems, a `\` is a part of a name, and the path does not change.
 */
export function toPosix(path: string, separator: string = sep): string {
  return separator === "/" ? path : path.split(separator).join("/");
}

/**
 * This function gives the key of a path for a map or a set: lower case on Windows and macOS, and `/` separators on Windows. On the other
 * systems, a `\` is a part of a name, and the key keeps it.
 * The key has no separator at its end, except for a root (`/` or `c:/`), and no long-path prefix of Windows. Thus two
 * normal absolute paths that `samePath` finds equal have one key.
 * The rules of `platform` apply. The default is the system of the host. The function does not resolve `.` and `..`.
 */
export function pathKey(path: string, platform: NodeJS.Platform = HOST): string {
  const slashes = toPosix(withoutLongPrefix(path, platform), rulesOf(platform).sep);
  const root = platform === "win32" && slashes.charAt(1) === ":" ? 3 : 1;
  let end = slashes.length;
  while (end > root && slashes.charAt(end - 1) === "/") end -= 1;
  const key = slashes.slice(0, end);
  return platform === "win32" || platform === "darwin" ? key.toLowerCase() : key;
}

/**
 * This function gives the name of one file or folder as Windows opens it: lower case, with no dots and no spaces at the end.
 * Thus `DB`, `db.` and `db ` give `db`. Another white space, for example a tab, is a part of the name. A guard that refuses a name
 * compares this key on each platform.
 * The function does not know the short names (`PROGRA~1`) and the streams (`a.txt:b`) of Windows.
 */
export function nameKey(name: string): string {
  let end = name.length;
  while (end > 0 && /[. ]/.test(name.charAt(end - 1))) end -= 1;
  return name.slice(0, end).toLowerCase();
}

/**
 * This function gives the key (`nameKey`) of each segment of a path. It splits at each `/` and each `\`, and drops the empty segments.
 * The segments `.` and `..` give an empty key, so a guard can refuse them.
 */
export function pathKeys(path: string): string[] {
  return path.split(/[\\/]/).filter((segment) => segment !== "").map(nameKey);
}

/**
 * This function gives the path of the nearest file or folder that has the name `name`. The search
 * starts in `from` and goes up to the root. The result is `null` when no folder has the name.
 */
export function findUp(name: string, from: string): string | null {
  let folder = resolve(from);
  for (;;) {
    const candidate = join(folder, name);
    if (existsSync(candidate)) return candidate;
    const parent = dirname(folder);
    if (parent === folder) return null;
    folder = parent;
  }
}
