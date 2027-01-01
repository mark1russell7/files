import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, sep } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { findEntries, findEntriesAsync, findFiles, findFilesAsync, walk, type FindOptions, type FoundEntry, type WalkEntry } from "./walk.ts";

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "files-walk-"));
  const files = [
    "README.md",
    "docs/guide.md",
    "docs/deep/page.mdx",
    "packages/a/src/index.ts",
    "packages/a/src/index.test.ts",
    "packages/a/dist/index.js",
    "packages/a/node_modules/x/index.ts",
    "packages/b/src/view.tsx",
    "packages/b/src/.hidden.ts",
    ".github/ci.yml",
  ];
  for (const file of files) {
    mkdirSync(join(root, file, ".."), { recursive: true });
    writeFileSync(join(root, file), "x");
  }
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

const rel = (file: string, from = root): string => relative(from, file).split(sep).join("/");

// The cases of the copy in ste-lint (src/files.test.ts)
describe("findFiles: the cases of ste-lint", () => {
  const find = (include: string[], ignore: string[] = ["**/*.test.ts", "**/dist/**", "**/.*"]): string[] =>
    findFiles({ root, include, ignore }).map((file) => rel(file));

  it("finds the files that match, with no ignored files, node_modules or duplicates, in order", () => {
    expect(find(["README.md", "docs/**/*.{md,mdx}", "packages/*/src/**/*.{ts,tsx}", "docs/guide.md"])).toEqual([
      "README.md",
      "docs/deep/page.mdx",
      "docs/guide.md",
      "packages/a/src/index.ts",
      "packages/b/src/view.tsx",
    ]);
  });

  it("finds a named file that an ignore pattern matches, and skips a missing file or folder", () => {
    expect(find(["packages/a/src/index.test.ts", "missing.md", "docs", "nothing/**/*.md"])).toEqual(["packages/a/src/index.test.ts"]);
  });

  it("accepts absolute patterns, also for the ignore patterns", () => {
    const absolute = root.split(sep).join("/");
    expect(find([`${absolute}/docs/**/*.{md,mdx}`])).toEqual(["docs/deep/page.mdx", "docs/guide.md"]);
    expect(find([`${absolute}/packages/*/src/**/*.ts`], [`${absolute}/packages/**/*.test.ts`])).toEqual([
      "packages/a/src/index.ts",
      "packages/b/src/.hidden.ts",
    ]);
    const docs = join(root, "docs");
    expect(findFiles({ root: docs, include: [`${absolute}/packages/b/**/*.tsx`], ignore: [] }).map((file) => rel(file))).toEqual([
      "packages/b/src/view.tsx",
    ]);
  });

  it("applies the ignore patterns relative to ignoreRoot", () => {
    const packages = join(root, "packages");
    expect(findFiles({ root: packages, include: ["**/*.ts"], ignore: ["packages/a/**"], ignoreRoot: root })).toEqual([
      join(root, "packages", "b", "src", ".hidden.ts"),
    ]);
    const all = findFiles({ root: packages, include: ["**/*.{ts,tsx}"], ignore: ["**/node_modules/**", "packages/a/**", "**/.*"], ignoreRoot: root });
    expect(all.map((file) => rel(file))).toEqual(["packages/b/src/view.tsx"]);
  });
});

describe("findFiles: the options", () => {
  it("keeps the dot entries out with dot: false", () => {
    expect(findFiles({ root, include: ["**/*"], dot: false }).map((file) => rel(file))).not.toContain("packages/b/src/.hidden.ts");
    expect(findFiles({ root, include: ["**/*"], dot: false }).map((file) => rel(file))).not.toContain(".github/ci.yml");
    expect(findFiles({ root, include: ["**/*"] }).map((file) => rel(file))).toContain(".github/ci.yml");
  });

  it("enters node_modules when skip does not name it", () => {
    expect(findFiles({ root, include: ["packages/a/**/*.ts"], skip: [] }).map((file) => rel(file))).toEqual([
      "packages/a/node_modules/x/index.ts",
      "packages/a/src/index.test.ts",
      "packages/a/src/index.ts",
    ]);
  });
});

describe("findEntries", () => {
  const found = (entries: FoundEntry[]): string[] => entries.map((entry) => `${entry.kind} ${rel(entry.path)}`);

  it("gives the folders and the files that match, with the base folder of x/**", () => {
    expect(found(findEntries({ root, include: ["docs/**"] }))).toEqual(["directory docs", "directory docs/deep", "file docs/deep/page.mdx", "file docs/guide.md"]);
  });

  it("gives the same files as findFiles", () => {
    for (const include of [["**/*.ts"], ["**/*"], ["packages/*/src/*.{ts,tsx}"], ["docs/**/*.md*"]]) {
      const files = findEntries({ root, include, ignore: ["**/dist/**"] }).filter((entry) => entry.kind === "file");
      expect(files.map((entry) => entry.path), include.join()).toEqual(findFiles({ root, include, ignore: ["**/dist/**"] }));
    }
  });

  it("does not enter an ignored folder, and enters a folder with contents that are not ignored", () => {
    const paths = (ignore: string[]): string[] => findEntries({ root, include: ["**"], ignore, skip: [] }).map((entry) => rel(entry.path));
    expect(paths(["packages/**"]).some((path) => path.startsWith("packages"))).toBe(false);
    expect(paths(["**/.*"])).toContain("packages/b/src/view.tsx");
    expect(paths(["**/.*"]).some((path) => path.includes("/."))).toBe(false);
    expect(paths(["docs/?"])).toContain("docs/guide.md");
  });

  it("skips node_modules and .git by default, and enters them with skip: []", () => {
    expect(found(findEntries({ root, include: ["packages/a/**"] }))).not.toContain("directory packages/a/node_modules");
    expect(found(findEntries({ root, include: ["packages/a/**"], skip: [] }))).toContain("file packages/a/node_modules/x/index.ts");
  });

  it("keeps the dot entries out of the wildcards with dot: false", () => {
    expect(found(findEntries({ root, include: ["**/*.ts"], dot: false }))).not.toContain("file packages/b/src/.hidden.ts");
    expect(found(findEntries({ root, include: [".github/*"], dot: false }))).toEqual(["file .github/ci.yml"]);
  });

  it("gives a path with no glob character as it is, and a link as a link", () => {
    symlinkSync(join(root, "docs"), join(root, "link"), "junction");
    expect(found(findEntries({ root, include: ["docs", "README.md", "missing", "link"] }))).toEqual(["file README.md", "directory docs", "symlink link"]);
    expect(found(findEntries({ root, include: ["*"] }))).toContain("symlink link");
    // The pattern names the link, so the walk enters it. A wildcard that finds the link does not enter it.
    expect(found(findEntries({ root, include: ["link/*.md"] }))).toEqual(["file link/guide.md"]);
    expect(found(findEntries({ root, include: ["*/*.md"] }))).toEqual(["file docs/guide.md"]);
  });
});

describe("findFilesAsync and findEntriesAsync", () => {
  /** The option sets of the tests of findFiles and findEntries above, with root and absolute patterns. */
  const optionSets = (): FindOptions[] => {
    const absolute = root.split(sep).join("/");
    const packages = join(root, "packages");
    const lint = ["**/*.test.ts", "**/dist/**", "**/.*"];
    return [
      { root, include: ["README.md", "docs/**/*.{md,mdx}", "packages/*/src/**/*.{ts,tsx}", "docs/guide.md"], ignore: lint },
      { root, include: ["packages/a/src/index.test.ts", "missing.md", "docs", "nothing/**/*.md"], ignore: lint },
      { root, include: [`${absolute}/packages/*/src/**/*.ts`], ignore: [`${absolute}/packages/**/*.test.ts`] },
      { root: join(root, "docs"), include: [`${absolute}/packages/b/**/*.tsx`] },
      { root: packages, include: ["**/*.ts"], ignore: ["packages/a/**"], ignoreRoot: root },
      { root, include: ["**/*"], dot: false },
      { root, include: ["packages/a/**"], skip: [] },
      { root, include: ["docs/**"] },
      { root, include: ["**"], ignore: ["**/.*"], skip: [] },
      { root, include: ["**"], ignore: ["docs/?"], skip: [] },
      { root, include: ["./docs/*", "docs", "README.md", "missing", "README.md/x"] },
    ];
  };

  it("give the results of findFiles and findEntries for each option set", async () => {
    symlinkSync(join(root, "docs"), join(root, "link"), "junction");
    for (const options of [...optionSets(), { root, include: ["*", "link", "link/**"] }]) {
      expect(await findFilesAsync(options), JSON.stringify(options.include)).toEqual(findFiles(options));
      expect(await findEntriesAsync(options), JSON.stringify(options.include)).toEqual(findEntries(options));
    }
  });

  it("give no entry for a path under a file, on each operating system", async () => {
    // Linux gives ENOTDIR for this path, and Windows gives ENOENT
    const options: FindOptions = { root, include: ["README.md/x", "README.md/x/y"] };
    expect(findEntries(options)).toEqual([]);
    expect(await findEntriesAsync(options)).toEqual([]);
    expect(findFiles(options)).toEqual([]);
    expect(await findFilesAsync(options)).toEqual([]);
  });

  it("give no entry for a pattern below a file", async () => {
    const options: FindOptions = { root, include: ["README.md/**", "README.md/x/*"] };
    expect(findFiles(options)).toEqual([]);
    expect(await findFilesAsync(options)).toEqual([]);
    expect(findEntries(options)).toEqual([]);
    expect(await findEntriesAsync(options)).toEqual([]);
  });

  it("reject with an error of the pattern", async () => {
    await expect(findFilesAsync({ root, include: ["{a,b*c}".repeat(13)] })).rejects.toThrow(RangeError);
  });

  it("give the event loop a turn during the walk", async () => {
    let turns = 0;
    let walking = true;
    const tick = (): void => {
      if (!walking) return;
      turns++;
      setImmediate(tick);
    };
    setImmediate(tick);
    const entries = await findEntriesAsync({ root, include: ["**"], skip: [] });
    walking = false;
    expect(entries.length).toBeGreaterThan(10);
    // The sync walk gives no turn. The async walk waits for 13 requests, one after the other.
    expect(turns).toBeGreaterThan(5);
  });
});

describe("walk", () => {
  const names = async (base: string, start: string[], exclude?: Set<string>): Promise<string[]> => {
    const out: string[] = [];
    for await (const entry of walk(base, start, { exclude })) out.push(`${entry.kind} ${entry.name}`);
    return out;
  };

  it("gives a folder before its contents, the contents in the order of their names, and each name one time", async () => {
    expect(await names(root, ["docs", "README.md", "docs"])).toEqual([
      "directory docs",
      "directory docs/deep",
      "file docs/deep/page.mdx",
      "file docs/guide.md",
      "file README.md",
    ]);
  });

  it("gives the absolute path and the lstat result of each entry", async () => {
    const entries: WalkEntry[] = [];
    for await (const entry of walk(root, ["docs/guide.md"])) entries.push(entry);
    expect(entries).toHaveLength(1);
    expect(entries[0]!.path).toBe(join(root, "docs", "guide.md"));
    expect(entries[0]!.stats.size).toBe(1);
  });

  it("leaves out an excluded path with its contents", async () => {
    expect(await names(root, ["docs"], new Set([join(root, "docs", "deep")]))).toEqual(["directory docs", "file docs/guide.md"]);
  });

  it("gives a link as a link and does not follow it", async () => {
    // A junction on Windows needs no privilege. The other systems ignore the type.
    symlinkSync(join(root, "docs"), join(root, "link"), "junction");
    expect(await names(root, ["link"])).toEqual(["symlink link"]);
  });

  it("throws the error of lstat for a name that does not exist", async () => {
    await expect(names(root, ["missing"])).rejects.toMatchObject({ code: "ENOENT" });
  });
});
