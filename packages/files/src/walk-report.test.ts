import { execFileSync } from "node:child_process";
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, sep } from "node:path";

import fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { globToRegExp } from "./glob.ts";
import { findEntries, findEntriesAsync, findFiles, findFilesAsync, LEFT_OUT_REASONS, walk, type FindOptions, type LeftOut } from "./walk.ts";

/** The mode bits and the user root do not stop a read on these hosts, so the tests with a real refused read do not start there. */
const noModes = process.platform === "win32" || process.getuid?.() === 0;

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "files-report-"));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

const rel = (path: string, from = root): string => relative(from, path).split(sep).join("/");

function write(...names: readonly string[]): void {
  for (const name of names) {
    mkdirSync(join(root, name, ".."), { recursive: true });
    writeFileSync(join(root, name), "x");
  }
}

/** This function makes a link to a folder or to a file of the root. A junction on Windows needs no privilege. */
const link = (target: string, name: string): void => symlinkSync(join(root, target), join(root, name), "junction");

const line = (one: LeftOut): string => [one.reason, one.kind, rel(one.path), one.code].filter((part) => part !== undefined && part !== null).join(" ");

/** This function gives the result of a walk and the lines of what it left out. */
function report<T>(find: (options: FindOptions) => T, options: Omit<FindOptions, "root">): { readonly result: T; readonly leftOut: string[] } {
  const leftOut: string[] = [];
  const result = find({ root, ...options, onLeftOut: (one) => leftOut.push(line(one)) });
  return { result, leftOut };
}

const files = (options: Omit<FindOptions, "root">) => {
  const { result, leftOut } = report(findFiles, options);
  return { found: result.map((path) => rel(path)), leftOut };
};
const entries = (options: Omit<FindOptions, "root">) => {
  const { result, leftOut } = report(findEntries, options);
  return { found: result.map((entry) => `${entry.kind} ${rel(entry.path)}`), leftOut };
};

describe("the list of what a walk left out", () => {
  it("names the links, the skipped folders and the ignored paths of findFiles", () => {
    write("a.txt", "b.log", ".git/config", "node_modules/p/i.js", "tmp/x.txt", "docs/c.txt");
    link("docs", "link");
    expect(files({ include: ["**/*"], ignore: ["*.log", "tmp"] })).toEqual({
      found: ["a.txt", "docs/c.txt"],
      leftOut: ["skipped directory .git", "ignored file b.log", "link symlink link", "skipped directory node_modules", "ignored directory tmp"],
    });
  });

  it("names a link to a folder that hides files, also when the pattern does not match the link", () => {
    write("docs/a.md");
    link("docs", "link");
    expect(files({ include: ["**/*.md"] })).toEqual({ found: ["docs/a.md"], leftOut: ["link symlink link"] });
    expect(entries({ include: ["**/*.md"] })).toEqual({ found: ["file docs/a.md"], leftOut: ["link symlink link"] });
    // findEntries gives the link itself, so its result tells it
    expect(entries({ include: ["*"] })).toEqual({ found: ["directory docs", "symlink link"], leftOut: [] });
  });

  it("does not name a path that no pattern asks for", () => {
    write("a.txt", "b.log", "docs/c.log");
    expect(files({ include: ["**/*.txt"] })).toEqual({ found: ["a.txt"], leftOut: [] });
  });

  it("names a pattern with no entry, a named folder, and a file in the place of a folder", () => {
    write("a.txt", "docs/c.txt");
    expect(files({ include: ["none.md", "none/**", "docs", "a.txt/**"] })).toEqual({
      found: [],
      leftOut: ["kind file a.txt", "kind directory docs", "missing none", "missing none.md"],
    });
    expect(entries({ include: ["none.md", "docs", "a.txt/**"] })).toEqual({ found: ["directory docs"], leftOut: ["kind file a.txt", "missing none.md"] });
  });

  it("does not name an entry that a second pattern finds", () => {
    write("a.test.ts", "b.test.ts");
    expect(files({ include: ["*.ts", "a.test.ts"], ignore: ["*.test.ts"] })).toEqual({ found: ["a.test.ts"], leftOut: ["ignored file b.test.ts"] });
  });

  it.skipIf(process.platform === "win32")("names a link with no target and an entry that is not a file", () => {
    write("a.txt");
    symlinkSync("none", join(root, "broken"));
    symlinkSync("loop", join(root, "loop"));
    execFileSync("mkfifo", [join(root, "fifo")]);
    const leftOut = ["link symlink broken", "kind other fifo", "link symlink loop"];
    expect(files({ include: ["*"] })).toEqual({ found: ["a.txt"], leftOut });
    expect(files({ include: ["a.txt", "broken", "fifo", "loop"] })).toEqual({ found: ["a.txt"], leftOut });
    expect(files({ include: ["broken/**"] })).toEqual({ found: [], leftOut: ["link symlink broken"] });
  });

  it("is a part of walk too", async () => {
    write("a/b.txt", "a/c/d.txt");
    const leftOut: string[] = [];
    const found: string[] = [];
    const exclude = new Set([join(root, "a", "c"), join(root, "gone")]);
    for await (const entry of walk(root, ["a", "none", "gone"], { exclude, onLeftOut: (one) => leftOut.push(line(one)) })) found.push(entry.name);
    expect(found).toEqual(["a", "a/b.txt"]);
    expect(leftOut).toEqual(["ignored directory a/c", "missing none", "ignored gone"]);
  });
});

describe.skipIf(noModes)("a folder with no read right", () => {
  beforeEach(() => {
    write("a.json", "private/b.json", "z/c.json");
    chmodSync(join(root, "private"), 0o000);
  });

  afterEach(() => {
    chmodSync(join(root, "private"), 0o755);
  });

  it("is one entry of the list, and the walk goes on", async () => {
    const leftOut = ["unreadable directory private EACCES"];
    expect(files({ include: ["**/*.json"] })).toEqual({ found: ["a.json", "z/c.json"], leftOut });
    expect(entries({ include: ["**"] })).toEqual({ found: ["file a.json", "directory private", "directory z", "file z/c.json"], leftOut });
    const byAsync = report(findFilesAsync, { include: ["**/*.json"] });
    expect((await byAsync.result).map((path) => rel(path))).toEqual(["a.json", "z/c.json"]);
    expect(byAsync.leftOut).toEqual(leftOut);

    const lines: string[] = [];
    const found: string[] = [];
    for await (const entry of walk(root, ["a.json", "private", "z"], { onLeftOut: (one) => lines.push(line(one)) })) found.push(entry.name);
    expect(found).toEqual(["a.json", "private", "z", "z/c.json"]);
    expect(lines).toEqual(leftOut);
  });

  it("is the error of the walk when the caller does not ask for the list", async () => {
    const options: FindOptions = { root, include: ["**/*.json"] };
    expect(() => findFiles(options)).toThrow(/EACCES/);
    expect(() => findEntries(options)).toThrow(/EACCES/);
    await expect(findFilesAsync(options)).rejects.toMatchObject({ code: "EACCES" });
    await expect(findEntriesAsync(options)).rejects.toMatchObject({ code: "EACCES" });
  });

  it("does not hide a file below it that a pattern names", () => {
    const include = ["private/b.json", "private/sub/*.json"];
    expect(() => findFiles({ root, include })).toThrow(/EACCES/);
    expect(() => findEntries({ root, include })).toThrow(/EACCES/);
    const leftOut = ["unreadable private/b.json EACCES", "unreadable private/sub EACCES"];
    expect(files({ include })).toEqual({ found: [], leftOut });
    expect(entries({ include })).toEqual({ found: [], leftOut });
  });
});

describe("a name with a bracket or a brace", () => {
  it("is in the result by its name, next to the files that the pattern matches", () => {
    write("app/s/page.tsx", "page1.md");
    write("app/[slug]/page.tsx", "page[1].md", "a{b}.md", "c].md");
    expect(files({ include: ["app/[slug]/page.tsx"] }).found).toEqual(["app/[slug]/page.tsx", "app/s/page.tsx"]);
    expect(files({ include: ["page[1].md", "a{b}.md", "c].md"] })).toEqual({ found: ["a{b}.md", "c].md", "page1.md", "page[1].md"], leftOut: [] });
    expect(entries({ include: ["app/[slug]"] }).found).toEqual(["directory app/[slug]", "directory app/s"]);
    // The ignore patterns do not apply to a name
    expect(files({ include: ["page[1].md"], ignore: ["**"] }).found).toEqual(["page[1].md"]);
  });

  it("has an escape for a pattern with a wildcard: a set of one bracket", () => {
    write("app/[slug]/page.tsx", "app/s/page.tsx");
    expect(files({ include: ["app/[[]slug]/*.tsx"] }).found).toEqual(["app/[slug]/page.tsx"]);
  });

  it("is not a gap when no such file exists", () => {
    write("a.ts", "b.ts");
    expect(files({ include: ["{a,b}.ts"] })).toEqual({ found: ["a.ts", "b.ts"], leftOut: [] });
  });
});

describe("the folder that a pattern names", () => {
  // Each row gave files in findFiles and nothing in findEntries, or an error in one of the two
  it("is entered by the two functions: a skipped name, an ignored folder and a link", () => {
    write("node_modules/p/i.js", "dist/a.js", "docs/deep/b.js");
    link("docs", "link");
    for (const [options, expected] of [
      [{ include: ["node_modules/**/*.js"] }, ["node_modules/p/i.js"]],
      [{ include: ["dist/**/*.js"], ignore: ["dist"] }, ["dist/a.js"]],
      [{ include: ["link/**/*.js"] }, ["link/deep/b.js"]],
      [{ include: ["dist/a.js/**"] }, []],
    ] as const) {
      expect(files(options).found, options.include[0]).toEqual(expected);
      expect(entries(options).found, options.include[0]).toEqual(expected.map((name) => `file ${name}`));
    }
    expect(entries({ include: ["link/**"] }).found).toEqual(["symlink link", "directory link/deep", "file link/deep/b.js"]);
    expect(entries({ include: ["dist/**"], ignore: ["dist"] })).toEqual({ found: ["file dist/a.js"], leftOut: ["ignored directory dist"] });
  });

  it("can be the root, also when the root is a link", () => {
    write("docs/a.md");
    link("docs", "link");
    const options: FindOptions = { root: join(root, "link"), include: ["**/*"] };
    expect(findFiles(options).map((path) => rel(path))).toEqual(["link/a.md"]);
    expect(findEntries(options).map((entry) => rel(entry.path))).toEqual(["link/a.md"]);
  });
});

/** This function gives each path below a folder with the functions of `node:fs` only. It does not enter a link. */
function everyPath(folder: string): string[] {
  return readdirSync(folder).flatMap((name) => {
    const path = join(folder, name);
    return lstatSync(path).isDirectory() ? [path, ...everyPath(path)] : [path];
  });
}

describe("on random trees and options", () => {
  // A write to the disk of Windows takes much more time
  const numRuns = process.platform === "win32" ? 100 : 300;
  const segment = fc.constantFrom("a", "b", ".c", "node_modules", ".git", "[a]", "{b}");
  const tree = fc.record({
    files: fc.array(fc.array(segment, { minLength: 1, maxLength: 3 }), { minLength: 1, maxLength: 8 }),
    links: fc.array(fc.tuple(segment, segment), { maxLength: 3 }),
  });
  const pattern = fc.array(fc.oneof(segment, fc.constantFrom("*", "**", "?", "[ab]", "{a,b}", ".*")), { minLength: 1, maxLength: 3 }).map((parts) => parts.join("/"));
  const options = fc.record({
    include: fc.array(pattern, { minLength: 1, maxLength: 3 }),
    ignore: fc.array(pattern, { maxLength: 2 }),
    skip: fc.option(fc.subarray(["node_modules", ".git", "a"]), { nil: undefined }),
    dot: fc.option(fc.boolean(), { nil: undefined }),
  });

  /** This function makes the tree below a new folder. A path that is taken stays as it is. */
  function make(shape: { readonly files: readonly string[][]; readonly links: ReadonlyArray<readonly [string, string]> }): string {
    const folder = mkdtempSync(join(root, "tree-"));
    const attempt = (action: () => void): void => {
      try {
        action();
      } catch (error) {
        if (!["EEXIST", "ENOTDIR", "EISDIR", "ENOENT", "EPERM"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
      }
    };
    for (const parts of shape.files) {
      attempt(() => {
        mkdirSync(join(folder, ...parts.slice(0, -1)), { recursive: true });
        writeFileSync(join(folder, ...parts), "x", { flag: "wx" });
      });
    }
    for (const [name, target] of shape.links) attempt(() => symlinkSync(join(folder, target), join(folder, `l${name}`), "junction"));
    return folder;
  }

  it("the two functions give the same files, and the sync form and the async form give the same list", async () => {
    let withFiles = 0;
    await fc.assert(
      fc.asyncProperty(tree, options, async (shape, chosen) => {
        const folder = make(shape);
        const named = new Set(chosen.include.map((one) => join(folder, ...one.split("/"))));
        const lists: LeftOut[][] = [[], [], [], []];
        const ask = (index: number): FindOptions => ({ root: folder, ...chosen, onLeftOut: (one) => lists[index]!.push(one) });
        const found = findFiles(ask(0));
        const all = findEntries(ask(1));
        // A link that a pattern names is a link in findEntries, and its target in findFiles
        const isFile = (path: string): boolean => statSync(path, { throwIfNoEntry: false })?.isFile() === true;
        const same = all.filter((one) => one.kind === "file" || (one.kind === "symlink" && named.has(one.path) && isFile(one.path)));
        expect(found).toEqual(same.map((one) => one.path));
        if (found.length > 0) withFiles++;
        expect(await findFilesAsync(ask(2))).toEqual(found);
        expect(await findEntriesAsync(ask(3))).toEqual(all);
        expect(lists[2]).toEqual(lists[0]);
        expect(lists[3]).toEqual(lists[1]);
        // The option changes no result
        expect(findFiles({ root: folder, ...chosen })).toEqual(found);
        expect(findEntries({ root: folder, ...chosen })).toEqual(all);
      }),
      { numRuns, seed: 1 },
    );
    expect(withFiles).toBeGreaterThan(numRuns / 6);
  });

  it("each path that a pattern matches is in the result, in the list, or below a folder of the list", () => {
    const reasons = new Set<string>();
    fc.assert(
      fc.property(tree, options, (shape, chosen) => {
        const folder = make(shape);
        const matchers = chosen.include.map((one) => globToRegExp(one, { dot: chosen.dot ?? true }));
        const asked = everyPath(folder).filter((path) => matchers.some((matcher) => matcher.test(rel(path, folder))));
        const entryPaths = (one: FindOptions): string[] => findEntries(one).map((entry) => entry.path);
        for (const find of [findFiles, entryPaths]) {
          const told = new Map<string, LeftOut>();
          const found = new Set(find({ root: folder, ...chosen, onLeftOut: (one) => told.set(one.path, one) }));
          for (const one of told.values()) reasons.add(one.reason);
          for (const path of asked) {
            // findFiles gives no folder, and a folder that it entered is not a gap
            if (found.has(path) || told.has(path) || (find === findFiles && lstatSync(path).isDirectory())) continue;
            const above = [...told.values()].some((one) => one.kind === "directory" && path.startsWith(one.path + sep));
            expect(above, `${rel(path, folder)} of ${JSON.stringify(chosen)}`).toBe(true);
          }
        }
      }),
      // The seed is fixed, because the test counts the reasons that the random trees reach
      { numRuns, seed: 1 },
    );
    expect([...reasons].every((reason) => (LEFT_OUT_REASONS as readonly string[]).includes(reason))).toBe(true);
    // The random trees must reach the reasons that need no fault
    expect([...reasons].sort()).toEqual(["ignored", "kind", "link", "missing", "skipped"]);
  });
});

describe("the option skipFolder", () => {
  /** This function tells if a folder is a repository of its own. A name does not tell it. */
  const ownRepository = (path: string): boolean => readdirSync(path).includes(".git");

  it("keeps findFiles and findEntries out of a folder that the function names, and tells it", async () => {
    write("a.txt", "sub/b.txt", "other/.git/config", "other/c.txt", "sub/deep/.git/config", "sub/deep/d.txt");
    const leftOut = ["skipped directory other", "skipped directory sub/deep"];
    expect(files({ include: ["**/*.txt"], skipFolder: ownRepository })).toEqual({ found: ["a.txt", "sub/b.txt"], leftOut });
    expect(entries({ include: ["**"], skipFolder: ownRepository })).toEqual({ found: ["file a.txt", "directory sub", "file sub/b.txt"], leftOut });
    const options = { root, include: ["**/*.txt"], skipFolder: ownRepository };
    expect(await findFilesAsync(options)).toEqual(findFiles(options));
  });

  it("does not ask for a name of skip, for an ignored folder, for a folder that no pattern needs, or for the folder that a pattern names", () => {
    write("node_modules/p.txt", "docs/c.txt", "src/x/a.txt");
    const asked: string[] = [];
    const skipFolder = (path: string): boolean => {
      asked.push(rel(path));
      return path === join(root, "src");
    };
    expect(files({ include: ["src/**/*.txt"], skipFolder }).found).toEqual(["src/x/a.txt"]);
    expect(files({ include: ["*.txt"], skipFolder }).found).toEqual([]);
    expect(asked).toEqual(["src/x"]);
    expect(files({ include: ["**/*.txt"], ignore: ["docs/**", "src/x/**"], skipFolder })).toEqual({ found: [], leftOut: ["ignored directory docs", "skipped directory node_modules", "skipped directory src"] });
    expect(asked).toEqual(["src/x", "src"]);
  });

  it("keeps walk out of a folder below its names", async () => {
    write("a/b.txt", "a/node_modules/p/i.js", "node_modules/q.js");
    const leftOut: string[] = [];
    const found: string[] = [];
    const skipFolder = (path: string): boolean => path.endsWith("node_modules");
    for await (const entry of walk(root, ["a", "node_modules"], { skipFolder, onLeftOut: (one) => leftOut.push(line(one)) })) found.push(entry.name);
    expect(found).toEqual(["a", "a/b.txt", "node_modules", "node_modules/q.js"]);
    expect(leftOut).toEqual(["skipped directory a/node_modules"]);
    // The folder is a name of its own, below another name. The order of the names does not change the files
    for (const names of [["a", "a/node_modules"], ["a/node_modules", "a"]]) {
      const both: string[] = [];
      for await (const entry of walk(root, names, { skipFolder, onLeftOut: (one) => both.push(line(one)) })) both.push(entry.name);
      expect(both.sort()).toEqual(["a", "a/b.txt", "a/node_modules", "a/node_modules/p", "a/node_modules/p/i.js"]);
    }
  });
});
