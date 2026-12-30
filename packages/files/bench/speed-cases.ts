/**
 * The cases of the speed gate of this package: a walk, the globs, the ignore rules, the text cache and the ZIP archives. Each case loads
 * the code from a checkout, so one script times the base commit and the head. The inputs have seeds, so each child gets the same work.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { pathToFileURL } from "node:url";
import type { SpeedArm, SpeedCase } from "@mark1russell7/rigor-bench/speed-gate";
import { canonicalJson, random, sha256Hex } from "@mark1russell7/rigor-generators";

type Archive = typeof import("../src/archive.ts");
type Glob = typeof import("../src/glob.ts");
type Ignore = typeof import("../src/ignore.ts");
type TextCache = typeof import("../src/text-cache.ts");
type Walk = typeof import("../src/walk.ts");

/** This function loads a module of the package from the folder of the package. */
async function load<T>(folder: string, file: string): Promise<T> {
  return (await import(pathToFileURL(join(folder, "src", file)).href)) as T;
}

/** This function gives the arm of a call. The hash is the hash of the result, so two children of one arm must give the same result. */
const armOf = (run: () => unknown): SpeedArm => ({ run, hash: sha256Hex(canonicalJson(run())) });

const NAMES = ["src", "test", "docs", "packages", "lib", "core", "a", "index", "node", "types"] as const;
const ENDS = ["ts", "tsx", "js", "json", "md", "test.ts"] as const;

/** This function gives `count` seeded relative paths, each with 1 to 5 folders. */
export function pathsOf(seed: string, count: number): string[] {
  const r = random(seed);
  return Array.from({ length: count }, (_, at) => `${Array.from({ length: r.int(1, 5) }, () => r.pick(NAMES)).join("/")}/${r.pick(NAMES)}${String(at)}.${r.pick(ENDS)}`);
}

const trees: string[] = [];

/** This function writes `count` small files of `pathsOf` into a new folder for temporary files. It gives the folder. */
export function treeOf(seed: string, count: number): string {
  const root = mkdtempSync(join(tmpdir(), "files-speed-"));
  trees.push(root);
  for (const path of pathsOf(seed, count)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), `The text of ${path}.\n`.repeat(20));
  }
  return root;
}

/** This function removes the folders of `treeOf`. */
export function removeTrees(): void {
  for (const root of trees.splice(0)) rmSync(root, { recursive: true, force: true });
}

const INCLUDE = ["packages/**/*.ts", "src/**/*.{ts,tsx}", "docs/*.md", "**/core/**"];
const IGNORE = ["**/*.test.ts", "**/lib/**"];
const RULES = "node_modules/\n*.log\n/lib/**/types\ndocs/**\n!docs/*.md\n[a-c]*.js\ntest/*/index*\n";

/** This function gives the entries of an archive: 200 seeded files of 2 KB. */
function entriesOf(): { name: string; bytes: Uint8Array; modified: Date }[] {
  const encoder = new TextEncoder();
  return pathsOf("files/speed/archive", 200).map((name) => ({ name, bytes: encoder.encode(`${name}\n`.repeat(Math.ceil(2048 / name.length))), modified: new Date("2026-01-01T00:00:00Z") }));
}

/** The cases by id. Each case takes the folder of the package, so the test of the cases stays in that folder. */
export const PACKAGE_CASES: Readonly<Record<string, SpeedCase>> = {
  "find the files of four patterns in 1000 files": async (folder) => {
    const { findFiles } = await load<Walk>(folder, "walk.ts");
    const root = treeOf("files/speed/walk", 1000);
    return armOf(() => findFiles({ root, include: INCLUDE, ignore: IGNORE }).map((path) => relative(root, path)));
  },
  "find the entries of a tree of 1000 files": async (folder) => {
    const { findEntries } = await load<Walk>(folder, "walk.ts");
    const root = treeOf("files/speed/walk", 1000);
    return armOf(() => findEntries({ root, include: ["**"], ignore: IGNORE }).map(({ path, kind }) => [relative(root, path), kind]));
  },
  "compile the six patterns of a walk": async (folder) => {
    const { globToRegExp } = await load<Glob>(folder, "glob.ts");
    // The source of an expression can change. Thus the hash reads what the expressions match.
    const paths = pathsOf("files/speed/glob", 50);
    const patterns = [...INCLUDE, ...IGNORE];
    const compile = (): RegExp[] => patterns.map((pattern) => globToRegExp(pattern));
    return { run: compile, hash: sha256Hex(canonicalJson(compile().map((regex) => paths.filter((path) => regex.test(path))))) };
  },
  "match 5000 paths with six patterns": async (folder) => {
    const { globToRegExp } = await load<Glob>(folder, "glob.ts");
    const paths = pathsOf("files/speed/glob", 5000);
    const patterns = [...INCLUDE, ...IGNORE].map((pattern) => globToRegExp(pattern));
    return armOf(() => patterns.map((regex) => paths.filter((path) => regex.test(path)).length));
  },
  "match 5000 paths with matchesGlob": async (folder) => {
    const { matchesGlob } = await load<Glob>(folder, "glob.ts");
    const paths = pathsOf("files/speed/glob", 5000);
    return armOf(() => paths.filter((path) => IGNORE.some((pattern) => matchesGlob(path, pattern))).length);
  },
  "read the ignore rules of 2000 paths": async (folder) => {
    const { compileIgnore, isIgnoredPath } = await load<Ignore>(folder, "ignore.ts");
    const paths = pathsOf("files/speed/ignore", 2000);
    return armOf(() => {
      const rules = compileIgnore(RULES, "") ?? [];
      return paths.filter((path) => isIgnoredPath(path, false, rules)).length;
    });
  },
  "read 500 unchanged files from the text cache": async (folder) => {
    const { FileTextCache } = await load<TextCache>(folder, "text-cache.ts");
    const root = treeOf("files/speed/cache", 500);
    const files = pathsOf("files/speed/cache", 500).map((path) => join(root, path));
    const cache = new FileTextCache();
    return armOf(() => files.reduce((sum, file) => sum + cache.read(file).text.length, 0));
  },
  "write a ZIP archive of 200 files": async (folder) => {
    const { writeZipEntries } = await load<Archive>(folder, "archive.ts");
    const entries = entriesOf();
    return armOf(() => writeZipEntries(entries).length);
  },
  "read a ZIP archive of 200 files": async (folder) => {
    const { readZipEntries, writeZipEntries } = await load<Archive>(folder, "archive.ts");
    const archive = writeZipEntries(entriesOf());
    return armOf(() => {
      const result = readZipEntries(archive);
      return result.ok ? result.entries.map((entry) => entry.name) : result.error;
    });
  },
  "list a ZIP archive of 200 files": async (folder) => {
    const { listZipEntries, writeZipEntries } = await load<Archive>(folder, "archive.ts");
    const archive = writeZipEntries(entriesOf());
    return armOf(() => {
      const result = listZipEntries(archive);
      return result.ok ? result.entries.map((entry) => entry.crc) : result.error;
    });
  },
};

/** The cases of the speed gate. Each one takes the root of a checkout of the repository. */
export const CASES: Readonly<Record<string, SpeedCase>> = Object.fromEntries(
  Object.entries(PACKAGE_CASES).map(([id, one]): [string, SpeedCase] => [id, (root) => one(join(root, "packages/files"))]),
);
