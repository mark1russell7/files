import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { toPosix } from "./paths.ts";
import { ReadAhead } from "./read-ahead.ts";
import { findEntries, findEntriesAsync, findFiles, findFilesAsync, walk, type FindOptions, type WalkOptions } from "./walk.ts";

/** The forms of one path in a pattern or in a name, and the end of a walk by a signal. */

let root = "";
const FILES = ["a.ts", "logs/.keep", "logs/one.log", "src/.env", "src/a.ts", "src/lib/b.ts", "src/lib/deep/c.ts", "src/gen/d.ts"];

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "files-walk-forms-"));
  for (const file of FILES) {
    mkdirSync(join(root, file, ".."), { recursive: true });
    writeFileSync(join(root, file), file);
  }
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

const name = (path: string): string => toPosix(relative(root, path));
const files = (options: Omit<FindOptions, "root">, from = root): string[] => findFiles({ root: from, ...options }).map(name);
const entries = (options: Omit<FindOptions, "root">): string[] => findEntries({ root, ...options }).map((entry) => name(entry.path));

describe("a pattern of a walk", () => {
  it.each(["src/*.ts", "./src/*.ts", "src//*.ts", "src/./*.ts", "src/lib/../*.ts", "src\\*.ts", ".//src///./*.ts"])("has one meaning in each form of its path: %s", (pattern) => {
    expect(files({ include: [pattern] })).toEqual(["src/a.ts"]);
  });

  it.each(["src/**/*.ts", "src/**//*.ts", "src/**/./*.ts"])("can have an empty segment or a point after a wildcard: %s", (pattern) => {
    expect(files({ include: [pattern] })).toEqual(["src/a.ts", "src/gen/d.ts", "src/lib/b.ts", "src/lib/deep/c.ts"]);
  });

  it("can start above the root, and can be absolute with a .. before the wildcard", () => {
    expect(files({ include: ["../*.ts"] }, join(root, "src"))).toEqual(["a.ts"]);
    expect(files({ include: [`${toPosix(root)}/src/lib/../*.ts`] })).toEqual(["src/a.ts"]);
    expect(files({ include: ["src/**/*.ts"], ignore: ["src//lib/../gen/*"] })).toEqual(["src/a.ts", "src/lib/b.ts", "src/lib/deep/c.ts"]);
  });

  it.each(["src//gen", "src/./gen", "src/lib/../gen", "./src/gen//"])("can have no glob character in ignore: %s", (pattern) => {
    expect(files({ include: ["src/**/*.ts"], ignore: [pattern] })).toEqual(["src/a.ts", "src/lib/b.ts", "src/lib/deep/c.ts"]);
  });

  it.each(["*/../a.ts", "src/{lib,..}/*.ts", "src/*/.."])("is an error for a .. after a glob character: %s", async (pattern) => {
    expect(() => files({ include: [pattern] })).toThrow(RangeError);
    expect(() => files({ include: ["**"], ignore: [pattern] })).toThrow(RangeError);
    await expect(findFilesAsync({ root, include: [pattern] })).rejects.toThrow(RangeError);
  });

  it("with a / at its end gives folders and no files", () => {
    expect(entries({ include: ["src/*/"] })).toEqual(["src/gen", "src/lib"]);
    expect(files({ include: ["src/*/"] })).toEqual([]);
    expect(entries({ include: ["src/lib/", "src/a.ts/"] })).toEqual(["src/lib"]);
    expect(files({ include: ["src/a.ts/"] })).toEqual([]);
  });
});

describe("an ignore pattern", () => {
  it("leaves out the contents of a folder and not the folder for *, and the folder too for ** and for a / at the end", () => {
    const logs = (ignore: string): string[] => entries({ include: ["logs", "**"], ignore: [ignore] }).filter((one) => one.startsWith("logs"));
    // The name "logs" is a pattern too, and the ignore patterns do not apply to it. The pattern ** alone tells the difference
    expect(entries({ include: ["**"], ignore: ["logs/*"] }).filter((one) => one.startsWith("logs"))).toEqual(["logs"]);
    for (const ignore of ["logs/**", "logs/", "logs", "l*/"]) expect(entries({ include: ["**"], ignore: [ignore] }).filter((one) => one.startsWith("logs")), ignore).toEqual([]);
    expect(logs("logs/one.log")).toEqual(["logs", "logs/.keep"]);
  });

  it("matches a dot entry also when the walk gives no dot entry for a wildcard", () => {
    const include = ["src/.env", "src/.e*", "src/a.ts", "src/*.ts"];
    expect(files({ include: ["src/.e*", "src/*.ts"], dot: false })).toEqual(["src/.env", "src/a.ts"]);
    expect(files({ include: ["src/.e*", "src/*.ts"], dot: false, ignore: ["src/*env"] })).toEqual(["src/a.ts"]);
    expect(files({ include, dot: false, ignore: ["**"] })).toEqual(["src/.env", "src/a.ts"]);
  });
});

describe("a folder that an ignore pattern matches", () => {
  it("is one gap of findFiles, and the walk does not look for its files", () => {
    for (const ignore of ["logs/", "logs"]) {
      const gaps: string[] = [];
      expect(files({ include: ["logs*/**"], ignore: [ignore], onLeftOut: (one) => gaps.push(`${one.reason} ${one.kind} ${name(one.path)}`) })).toEqual([]);
      expect(gaps).toEqual(["ignored directory logs"]);
    }
  });

  it("is not in the result when a pattern names it as its base, and its contents are", () => {
    const gaps: string[] = [];
    expect(entries({ include: ["src/lib/**"], ignore: ["src/lib"], onLeftOut: (one) => gaps.push(`${one.reason} ${name(one.path)}`) })).toEqual(["src/lib/b.ts", "src/lib/deep", "src/lib/deep/c.ts"]);
    expect(gaps).toEqual(["ignored src/lib"]);
    expect(entries({ include: ["src/lib/**"] })[0]).toBe("src/lib");
  });
});

describe("walk", () => {
  const names = async (from: readonly string[], options?: WalkOptions): Promise<string[]> => {
    const found: string[] = [];
    for await (const entry of walk(root, from, options)) found.push(entry.name);
    return found;
  };

  it("gives a path one time for each form of its name, with the first name in its normal form", async () => {
    const expected = ["src/lib", "src/lib/b.ts", "src/lib/deep", "src/lib/deep/c.ts"];
    expect(await names(["./src//lib/", "src/lib", "src/x/../lib", "src/lib/b.ts"])).toEqual(expected);
  });

  it("gives the base as a point, and its contents with no point", async () => {
    expect((await names(["."])).slice(0, 4)).toEqual([".", "a.ts", "logs", "logs/.keep"]);
    expect(await names(["./"])).toEqual(await names(["."]));
  });

  it("leaves out a relative path of exclude, which is relative to the base", async () => {
    const expected = ["src", "src/.env", "src/a.ts", "src/gen", "src/gen/d.ts"];
    expect(await names(["src"], { exclude: new Set(["src/lib/"]) })).toEqual(expected);
    expect(await names(["src"], { exclude: new Set([join(root, "src/lib")]) })).toEqual(expected);
  });

  it("does not skip a folder of the names in another form", async () => {
    expect(await names(["src", "./src/lib/"], { skipFolder: (path) => path.endsWith("lib") })).toContain("src/lib/b.ts");
  });
});

describe("the signal of a walk", () => {
  const reason = new Error("the user left");

  it("ends each async walk with its reason, before the first read", async () => {
    const signal = AbortSignal.abort(reason);
    await expect(findFilesAsync({ root, include: ["**"], signal })).rejects.toBe(reason);
    await expect(findEntriesAsync({ root, include: ["**"], signal })).rejects.toBe(reason);
    await expect(walk(root, ["src"], { signal }).next()).rejects.toBe(reason);
  });

  it("ends a walk that runs, with no later call of the caller", async () => {
    const controller = new AbortController();
    const asked: string[] = [];
    const skipFolder = (path: string): boolean => {
      asked.push(name(path));
      controller.abort(reason);
      return false;
    };
    await expect(findFilesAsync({ root, include: ["**"], skipFolder, signal: controller.signal })).rejects.toBe(reason);
    expect(asked).toEqual(["logs", "src"]);
  });

  it("does not change the walk when it does not abort", async () => {
    const { signal } = new AbortController();
    expect(await findFilesAsync({ root, include: ["**"], signal })).toEqual(findFiles({ root, include: ["**"] }));
  });
});

describe("ReadAhead", () => {
  /** A reader whose reads end when the test says so. */
  function controlled() {
    const open = new Map<string, () => void>();
    const started: string[] = [];
    const reads = new ReadAhead<string>((path) => {
      started.push(path);
      return new Promise((done) => open.set(path, () => done(path)));
    });
    return { reads, open, started };
  }
  const paths = (count: number, start = "p"): string[] => Array.from({ length: count }, (_, index) => `${start}${index}`);

  it("starts at most 16 reads at one time, in the order of the walk", async () => {
    const { reads, open, started } = controlled();
    reads.plan(paths(40));
    expect(started).toEqual(paths(16));
    open.get("p0")!();
    expect(await reads.read("p0")).toBe("p0");
    expect(started).toHaveLength(17);
    // The folders below p0 come before p17
    reads.plan(["p0/a", "p0/b"]);
    open.get("p1")!();
    await reads.read("p1");
    expect(started.at(-1)).toBe("p0/a");
  });

  it("holds at most 256 results, and reads a path that has no read yet", async () => {
    const started: string[] = [];
    const reads = new ReadAhead<string>((path) => (started.push(path), Promise.resolve(path)));
    reads.plan(paths(1000));
    await new Promise(setImmediate);
    expect(started).toHaveLength(256);
    for (const path of paths(1000)) expect(await reads.read(path)).toBe(path);
    expect(started).toEqual(paths(1000));
  });

  it("gives an error only to the walk that asks for the path, and starts nothing after its end", async () => {
    const reads = new ReadAhead<string>((path) => Promise.reject(new Error(path)));
    reads.plan(["a", "b"]);
    await expect(reads.read("a")).rejects.toThrow("a");
    const other = controlled();
    other.reads.plan(paths(20));
    other.reads.stop();
    other.open.get("p0")!();
    await new Promise(setImmediate);
    expect(other.started).toHaveLength(16);
  });
});

describe("a root with a glob character in its name", () => {
  it.each(["[slug]", "{a}", "(x)"])("%s is plain text in an absolute pattern", async (name) => {
    const top = join(root, name);
    mkdirSync(join(top, "deep"), { recursive: true });
    for (const file of ["page.tsx", "deep/page.tsx", "deep/x.ts"]) writeFileSync(join(top, file), "");
    const base = toPosix(top);
    const names = (files: readonly string[]): string[] => files.map((file) => toPosix(relative(top, file)));
    try {
      expect(names(findFiles({ root: top, include: [`${base}/*.tsx`] }))).toEqual(["page.tsx"]);
      expect(names(findFiles({ root: top, include: [`${base}/page.tsx`] }))).toEqual(["page.tsx"]);
      expect(names(await findFilesAsync({ root: top, include: [`${base}/./**//*.tsx`], ignore: [`${base}/deep/**`] }))).toEqual(["page.tsx"]);
    } finally {
      rmSync(top, { recursive: true, force: true });
    }
  });
});

describe("a name of walk with a slash at its start", () => {
  it("is below the base", async () => {
    const found: string[] = [];
    for await (const { name } of walk(root, ["/src/lib", "src/lib", "/"], { skipFolder: () => true })) found.push(name);
    expect(found).toEqual(["src/lib", "src/lib/b.ts", ".", "a.ts"]);
  });
});

describe("a link in a walk with a pattern for folders", () => {
  it("is not a folder", () => {
    symlinkSync(join(root, "src", "lib"), join(root, "src", "link"), "junction");
    try {
      expect(entries({ include: ["src/*/"] })).toEqual(["src/gen", "src/lib"]);
    } finally {
      rmSync(join(root, "src", "link"), { recursive: true, force: true });
    }
  });
});
