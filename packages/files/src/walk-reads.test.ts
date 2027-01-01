import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { seedOf } from "@mark1russell7/rigor-generators";
import fc from "fast-check";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { globToRegExp } from "./glob.ts";
import { toPosix } from "./paths.ts";
import { findEntries, findEntriesAsync, findFiles, findFilesAsync, type FindOptions } from "./walk.ts";

/** The folders that the walks read, in their sequence. */
const reads = vi.hoisted((): string[] => []);

/** The count of async reads that run, and the most of them at one time. */
const flight = vi.hoisted(() => ({ now: 0, most: 0 }));

vi.mock("node:fs", async (load) => {
  const real = await load<typeof import("node:fs")>();
  return { ...real, readdirSync: (...args: Parameters<typeof real.readdirSync>) => (reads.push(String(args[0])), real.readdirSync(...args)) };
});
vi.mock("node:fs/promises", async (load) => {
  const real = await load<typeof import("node:fs/promises")>();
  return { ...real, readdir: (...args: Parameters<typeof real.readdir>) => {
      reads.push(String(args[0]));
      flight.most = Math.max(flight.most, ++flight.now);
      return real.readdir(...args).finally(() => void (flight.now -= 1));
    } };
});

const FILES = ["a.json", "x.ts", "src/a.ts", "src/b.json", "src/lib/a.ts", "src/lib/deep/b.ts", "test/a.ts", "test/lib/a.ts", ".conf/a.json", "src/.hid/a.ts", "src/.hid/lib/a.ts"];
const FOLDERS = ["src", "src/lib", "src/lib/deep", "test", "test/lib", ".conf", "src/.hid", "src/.hid/lib"];

let root: string;

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "files-walk-reads-"));
  for (const folder of FOLDERS) mkdirSync(join(root, folder), { recursive: true });
  for (const file of FILES) writeFileSync(join(root, file), "");
});
afterAll(() => rmSync(root, { recursive: true, force: true }));
beforeEach(() => void (reads.length = 0));

const name = (path: string): string => toPosix(relative(root, path));

/** This function gives the folders that the four walks read. The root has the name "". Each walk must read the same folders. */
async function readsOf(options: Omit<FindOptions, "root">): Promise<string[]> {
  const walks = [findFiles, findFilesAsync, findEntries, findEntriesAsync];
  const lists: string[][] = [];
  for (const walk of walks) {
    reads.length = 0;
    await walk({ root, ...options });
    lists.push(reads.map(name).sort());
  }
  for (const list of lists) expect(list).toEqual(lists[0]);
  return lists[0]!;
}

describe("the async walks", () => {
  it.each([["findFilesAsync", findFilesAsync], ["findEntriesAsync", findEntriesAsync]])("%s reads the folders of one folder at the same time", async (_name, walk) => {
    flight.most = 0;
    await walk({ root, include: ["**/*.ts"] });
    expect(flight.most).toBeGreaterThanOrEqual(3);
  });
});

describe("the folders that a walk reads", () => {
  it.each<[string, string[]]>([
    ["*.json", [""]],
    ["src/*.ts", ["src"]],
    ["*/a.ts", ["", ".conf", "src", "test"]],
    ["*/lib/*.ts", ["", ".conf", "src", "src/lib", "test", "test/lib"]],
    ["{src,test}/*.ts", ["", "src", "test"]],
    ["{src/lib/,test/}*.ts", ["", "src", "src/lib", "test"]],
    ["*/lib/**/*.ts", ["", ".conf", "src", "src/lib", "src/lib/deep", "test", "test/lib"]],
  ])("are only the folders that %s needs", async (pattern, folders) => {
    expect(await readsOf({ include: [pattern] })).toEqual(folders);
  });

  it("have no dot folder when a wildcard does not match a dot entry", async () => {
    expect(await readsOf({ include: ["*/*.ts"], dot: false })).toEqual(["", "src", "test"]);
    expect(await readsOf({ include: ["**/*.ts"], dot: false })).toEqual(["", "src", "src/lib", "src/lib/deep", "test", "test/lib"]);
  });

  it("are read one time for some patterns", async () => {
    expect(await readsOf({ include: ["**/*.ts", "**/*.json", "src/**/*.md"] })).toEqual(["", ...FOLDERS].sort());
  });

  it("can have a match: the walk finds the files and the folders that the glob matches", () => {
    const part = fc.constantFrom("*", "**", "src", "lib", "deep", ".hid", ".*", "[!s]*", "?rc", "{src,test}", "{src/,}lib", "l{ib,/a}", "{**,.conf}", "*.ts", "a.*", "{a,b}.{ts,json}");
    const pattern = fc.array(part, { minLength: 1, maxLength: 4 }).map((parts) => parts.join("/"));
    let found = 0;
    fc.assert(
      fc.property(fc.array(pattern, { minLength: 1, maxLength: 3 }), fc.boolean(), (include, dot) => {
        const globs = include.filter((one) => /[*?[{]/.test(one));
        const matches = (path: string): boolean => globs.some((one) => globToRegExp(one, { dot }).test(path));
        const files = FILES.filter(matches).sort();
        found += files.length;
        expect(findFiles({ root, include: globs, dot }).map(name)).toEqual(files);
        expect(findEntries({ root, include: globs, dot }).map((entry) => name(entry.path)).sort()).toEqual([...files, ...FOLDERS.filter(matches)].sort());
      }),
      { seed: seedOf("files/walk-reads"), numRuns: 500 },
    );
    expect(found).toBeGreaterThan(500);
  }, 60_000);
});
