import { mkdtempSync, readFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { seedOf } from "@mark1russell7/rigor-generators";
import fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { pathKey } from "./paths.ts";
import { cacheBytesFor, DEFAULT_CACHE_BYTES, FileTextCache, filesMark } from "./text-cache.ts";

/** A step that the next read of a file does after its read, as a second program that writes at that time. */
const between = vi.hoisted(() => ({ step: undefined as (() => void) | undefined }));

/** The parts that replace a part of each stat, as a file system whose clock did not tick and that gave the same file id again. */
const stat = vi.hoisted(() => ({ parts: undefined as { dev?: number; ino?: number; mtimeMs?: number; ctimeMs?: number } | undefined, error: undefined as Error | undefined }));

/** The heap limit of the process, when a test sets it. */
const heap = vi.hoisted(() => ({ limit: undefined as number | undefined }));

vi.mock("node:v8", async (load) => {
  const v8 = await load<typeof import("node:v8")>();
  return { ...v8, getHeapStatistics: () => ({ ...v8.getHeapStatistics(), ...(heap.limit === undefined ? {} : { heap_size_limit: heap.limit }) }) };
});

vi.mock("node:fs", async (load) => {
  const fs = await load<typeof import("node:fs")>();
  return {
    ...fs,
    statSync: ((...args: Parameters<typeof fs.statSync>) => {
      if (stat.error) throw stat.error;
      const stats = fs.statSync(...args);
      return stats === undefined || stat.parts === undefined ? stats : Object.assign(stats, stat.parts);
    }) as typeof fs.statSync,
    readFileSync: ((...args: Parameters<typeof fs.readFileSync>) => {
      const text = fs.readFileSync(...args);
      const { step } = between;
      between.step = undefined;
      step?.();
      return text;
    }) as typeof fs.readFileSync,
  };
});

let root: string;
const at = (name: string): string => join(root, name);

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "files-text-cache-"));
});

afterEach(() => {
  between.step = undefined;
  stat.parts = undefined;
  stat.error = undefined;
  heap.limit = undefined;
  vi.useRealTimers();
  rmSync(root, { recursive: true, force: true });
});

/** The part of the limit that a file uses with the text of `length` characters: a fixed cost, the key and the text. */
const cost = (name: string, length: number): number => 250 + pathKey(at(name)).length + length;

/** One fixed time in whole seconds, so two files have the same write time. */
const T = 1_790_000_000;

/** This function writes a file with a temporary file and a rename. The file gets the write time `T`. */
function replaceWithSameTime(file: string, text: string): void {
  writeFileSync(`${file}.tmp`, text);
  utimesSync(`${file}.tmp`, T, T);
  renameSync(`${file}.tmp`, file);
}

/** This function moves the clock to a time after the writes of a test. Thus each write is old, and the stats show each change. */
function muchLater(): void {
  vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 3_600_000 });
}

/** This function moves the clock to a time. */
function moveTo(now: number): void {
  vi.useFakeTimers({ toFake: ["Date"], now });
}

describe("FileTextCache", () => {
  it("reads an unchanged file one time, and then gives its text from memory", () => {
    muchLater();
    writeFileSync(at("a"), '{"n":1}');
    const cache = new FileTextCache();
    const first = cache.read(at("a"));
    expect(first.text).toBe('{"n":1}');
    expect(first.stats.size).toBe(7);
    expect(cache.read(at("a"))).toBe(first);
    expect(cache.counts()).toEqual({ hits: 1, reads: 1, entries: 1, bytes: 7, readBytes: 7, evictions: 0, clears: 0 });
  });

  it("reads again after an atomic write of the same size with the same write time", () => {
    replaceWithSameTime(at("a"), "one");
    const cache = new FileTextCache();
    cache.read(at("a"));
    const old = statSync(at("a"));
    replaceWithSameTime(at("a"), "two");
    expect(statSync(at("a"))).toMatchObject({ mtimeMs: old.mtimeMs, size: old.size });
    expect(cache.read(at("a")).text).toBe("two");
    expect(cache.counts()).toMatchObject({ hits: 0, reads: 2, entries: 1, bytes: 3 });
  });

  it("reads again when the file changes during the read, and gives the text and the stats of one version", () => {
    writeFileSync(at("a"), "old");
    const cache = new FileTextCache();
    between.step = () => writeFileSync(at("a"), "longer");
    const { text, stats } = cache.read(at("a"));
    expect([text, stats.size]).toEqual(["longer", 6]);
    expect(cache.counts()).toMatchObject({ entries: 1, bytes: 6, reads: 1, readBytes: 9 });
  });

  it("keeps no entry for a file that changes during each read, and gives the stats from before the read", () => {
    writeFileSync(at("a"), "1");
    const cache = new FileTextCache();
    let writes = 1;
    const write = (): void => {
      writes += 1;
      writeFileSync(at("a"), "1".repeat(writes));
      between.step = write;
    };
    between.step = write;
    const { text, stats } = cache.read(at("a"));
    between.step = undefined;
    expect([text, stats.size, writes]).toEqual(["111", 3, 4]);
    expect(cache.counts()).toMatchObject({ entries: 0, bytes: 0, reads: 1 });
    expect(cache.read(at("a")).text).toBe("1111");
  });

  it("reads again when another file system is at the path", () => {
    muchLater();
    writeFileSync(at("a"), "one");
    stat.parts = { dev: 1, ino: 7, mtimeMs: T, ctimeMs: T };
    const cache = new FileTextCache();
    cache.read(at("a"));
    writeFileSync(at("a"), "two");
    const mark = filesMark([at("a")]);
    stat.parts = { ...stat.parts, dev: 2 };
    expect(cache.read(at("a")).text).toBe("two");
    expect(filesMark([at("a")])).not.toBe(mark);
  });

  it("reads again after forget and after clear, and forget of an unknown file does nothing", () => {
    writeFileSync(at("a"), "x");
    const cache = new FileTextCache();
    cache.read(at("a"));
    cache.forget(at("none"));
    cache.forget(at("a"));
    expect(cache.counts()).toMatchObject({ entries: 0, bytes: 0 });
    cache.read(at("a"));
    cache.clear();
    expect(cache.counts()).toMatchObject({ entries: 0, bytes: 0, clears: 1 });
    cache.read(at("a"));
    expect(cache.counts()).toMatchObject({ hits: 0, reads: 3, readBytes: 3 });
  });

  it("throws for a missing file, and holds no text of a file that went away", () => {
    writeFileSync(at("a"), "x");
    const cache = new FileTextCache();
    cache.read(at("a"));
    rmSync(at("a"));
    expect(() => cache.read(at("a"))).toThrow(/ENOENT/);
    expect(cache.counts()).toMatchObject({ entries: 0, bytes: 0 });
  });

  it("holds at most maxBytes, and removes the entry with the oldest read first", () => {
    muchLater();
    const cache = new FileTextCache(2 * cost("a", 5));
    for (const name of ["a", "b", "c"]) writeFileSync(at(name), "12345");
    cache.read(at("a"));
    cache.read(at("b"));
    cache.read(at("a"));
    cache.read(at("c"));
    expect(cache.counts()).toMatchObject({ entries: 2, bytes: 10, evictions: 1 });
    cache.read(at("a"));
    cache.read(at("c"));
    expect(cache.counts().hits).toBe(3);
    cache.read(at("b"));
    expect(cache.counts()).toMatchObject({ reads: 4, evictions: 2 });
  });

  it("has a limit also for empty files", () => {
    muchLater();
    const cache = new FileTextCache(2 * cost("a", 0));
    for (const name of ["a", "b", "c"]) writeFileSync(at(name), "");
    for (const name of ["a", "b", "c"]) cache.read(at(name));
    expect(cache.counts()).toMatchObject({ entries: 2, bytes: 0, evictions: 1 });
  });

  it("gives a file larger than the limit, removes no other entry for it, and keeps it out of memory", () => {
    const cache = new FileTextCache(cost("small", 5));
    writeFileSync(at("small"), "1234");
    writeFileSync(at("large"), "123456");
    cache.read(at("small"));
    expect(cache.read(at("large")).text).toBe("123456");
    expect(cache.counts()).toMatchObject({ entries: 1, bytes: 4, evictions: 0 });
  });

  it("refuses a limit that is not 0 or more", () => {
    expect(() => new FileTextCache(-1)).toThrow(RangeError);
    expect(() => new FileTextCache(Number.NaN)).toThrow(RangeError);
    expect(new FileTextCache(0).maxBytes).toBe(0);
  });

  it("gives the same text as a read of the file for each run of writes, reads, forgets and clears, and never passes its limit", () => {
    const name = fc.constantFrom("a", "b", "c");
    const step = fc.oneof(
      fc.record({ kind: fc.constant("write" as const), name, text: fc.oneof(fc.string({ maxLength: 8 }), fc.constantFrom("a", "b", "c", "d")) }),
      fc.record({ kind: fc.constant("read" as const), name }),
      fc.record({ kind: fc.constant("forget" as const), name }),
      fc.record({ kind: fc.constant("clear" as const) }),
    );
    fc.assert(
      fc.property(fc.array(step, { maxLength: 30 }), fc.integer({ min: 0, max: 20 }), fc.nat(3), (steps, text, files) => {
        const limit = files * cost("a", 0) + text;
        for (const file of ["a", "b", "c"]) replaceWithSameTime(at(file), file);
        const cache = new FileTextCache(limit);
        for (const one of steps) {
          if (one.kind === "write") replaceWithSameTime(at(one.name), one.text);
          else if (one.kind === "read") expect(cache.read(at(one.name)).text).toBe(readFileSync(at(one.name), "utf8"));
          else if (one.kind === "forget") cache.forget(at(one.name));
          else cache.clear();
          const { bytes, entries } = cache.counts();
          expect(entries * cost("a", 0) + bytes).toBeLessThanOrEqual(limit);
          expect(bytes).toBeGreaterThanOrEqual(0);
          if (entries === 0) expect(bytes).toBe(0);
        }
      }),
      { numRuns: 60, seed: seedOf("steps of the text cache") },
    );
  });
});

describe("a file soon after its write", () => {
  /** A time of the last change with a part of a second. */
  const tick = 1_790_000_000_123;

  it("gives the text of each atomic write of one size", () => {
    const cache = new FileTextCache();
    for (let n = 0; n < 2000; n++) {
      const text = String(n).padStart(6, "0");
      replaceWithSameTime(at("a"), text);
      expect(cache.read(at("a")).text).toBe(text);
    }
  });

  it("gives the text of each write, also when three writes have the same stats", () => {
    stat.parts = { ino: 1, mtimeMs: T * 1000, ctimeMs: tick };
    const cache = new FileTextCache();
    for (const [text, age] of [["A", 0], ["B", 5], ["C", 15]] as const) {
      moveTo(tick + age);
      replaceWithSameTime(at("a"), text);
      expect(cache.read(at("a")).text).toBe(text);
    }
    expect(cache.counts()).toMatchObject({ hits: 0, reads: 3, entries: 1, bytes: 1 });
  });

  it.each([
    ["with a part of a second", { ctimeMs: tick }, tick, 50],
    ["in whole seconds", { ctimeMs: T * 1000 }, T * 1000, 2100],
    ["of the last write, when the file system has no time of the last change", { ctimeMs: 0, mtimeMs: tick }, tick, 50],
  ])("comes from memory when the change is old enough: a time %s", (_name, parts, changed, age) => {
    stat.parts = parts;
    writeFileSync(at("a"), "x");
    const cache = new FileTextCache();
    moveTo(changed + age - 1);
    const first = cache.read(at("a"));
    // The object stays the same while the text stays the same, so a caller can keep a result for it
    expect(cache.read(at("a"))).toBe(first);
    expect(cache.counts()).toMatchObject({ hits: 0, reads: 2, entries: 1 });
    moveTo(changed + age);
    expect(cache.read(at("a"))).toBe(first);
    expect(cache.counts()).toMatchObject({ hits: 0, reads: 3 });
    expect(cache.read(at("a"))).toBe(first);
    expect(cache.counts()).toMatchObject({ hits: 1, reads: 3, entries: 1, bytes: 1 });
  });

  it("is not old when the write is after the start of the read", () => {
    stat.parts = { ino: 1, mtimeMs: tick, ctimeMs: tick };
    writeFileSync(at("a"), "A");
    const cache = new FileTextCache();
    moveTo(tick + 10);
    // The clock moves on during the read, and the age at the start of the read decides
    between.step = () => moveTo(tick + 500);
    cache.read(at("a"));
    writeFileSync(at("a"), "B");
    expect(cache.read(at("a")).text).toBe("B");
  });

  it.each([
    ["the time of the last change", { ctimeMs: tick + 20 }],
    ["the time of the last write", { mtimeMs: tick + 20 }],
    ["the file id", { ino: 2 }],
  ])("is read again when only %s is different", (_name, changed) => {
    const parts = { ino: 1, mtimeMs: tick, ctimeMs: tick };
    stat.parts = parts;
    writeFileSync(at("a"), "A");
    const cache = new FileTextCache();
    moveTo(tick + 60_000);
    const mark = filesMark([at("a")]);
    cache.read(at("a"));
    writeFileSync(at("a"), "B");
    stat.parts = { ...parts, ...changed };
    expect(cache.read(at("a")).text).toBe("B");
    expect(filesMark([at("a")])).not.toBe(mark);
  });
});

describe("the limit of the cache", () => {
  const MB = 1024 * 1024;

  it("is three times the data, not less than the default, and at most one eighth of the heap", () => {
    expect(cacheBytesFor(0, 4096 * MB)).toBe(DEFAULT_CACHE_BYTES);
    expect(cacheBytesFor(100 * MB, 4096 * MB)).toBe(300 * MB);
    expect(cacheBytesFor(1000 * MB, 4096 * MB)).toBe(512 * MB);
    expect(cacheBytesFor(1000 * MB, 512 * MB)).toBe(64 * MB);
  });

  it("has the heap as its bound also with no argument", () => {
    expect(new FileTextCache().maxBytes).toBe(cacheBytesFor(0));
  });

  it("follows the data after fit: a larger limit holds more", () => {
    muchLater();
    const cache = new FileTextCache(cost("a", 7));
    for (const name of ["a", "b"]) writeFileSync(at(name), "1234567");
    cache.read(at("a"));
    cache.fit(100);
    expect(cache.maxBytes).toBe(cacheBytesFor(100));
    cache.read(at("b"));
    expect(cache.counts()).toMatchObject({ entries: 2, evictions: 0 });
  });

  it("removes the oldest entries at once when fit gives a lower limit", () => {
    const cache = new FileTextCache(5000);
    for (const name of ["a", "b", "c"]) writeFileSync(at(name), "12345");
    for (const name of ["a", "b", "c"]) cache.read(at(name));
    heap.limit = 8 * 2 * cost("a", 5);
    cache.fit(100);
    expect(cache.maxBytes).toBe(2 * cost("a", 5));
    expect(cache.counts()).toMatchObject({ entries: 2, bytes: 10, evictions: 1 });
  });
});

describe("filesMark", () => {
  it("is the same with no change, and another one after a write, a new file and a removed file", () => {
    muchLater();
    replaceWithSameTime(at("a"), "one");
    const files = [at("a"), at("b")];
    const marks = [filesMark(files)];
    expect(filesMark(files)).toBe(marks[0]);
    expect(marks[0]).toContain(JSON.stringify([at("b"), "absent"]));
    replaceWithSameTime(at("a"), "two");
    marks.push(filesMark(files));
    replaceWithSameTime(at("b"), "x");
    marks.push(filesMark(files));
    rmSync(at("a"));
    marks.push(filesMark(files));
    expect(new Set(marks).size).toBe(4);
    expect(filesMark([])).toBe("");
  });

  it("is another one for each other list of files, also with a line break in a name", () => {
    const lists = [["a", "b"], ["a\n[\"b\",\"absent\"]"], ["a absent\nb"], ["a"], ["b", "a"]].map((names) => names.map(at));
    expect(new Set(lists.map(filesMark)).size).toBe(lists.length);
  });

  it("tells absent for a path under a file, and throws each other error", () => {
    writeFileSync(at("a"), "x");
    expect(filesMark([join(at("a"), "b")])).toBe(JSON.stringify([join(at("a"), "b"), "absent"]));
    stat.error = Object.assign(new Error("ENOTDIR"), { code: "ENOTDIR" });
    expect(filesMark([at("a")])).toBe(JSON.stringify([at("a"), "absent"]));
    stat.error = Object.assign(new Error("EACCES"), { code: "EACCES" });
    expect(() => filesMark([at("a")])).toThrow("EACCES");
  });

  it("is another one at each call while a file has a change that is not old", () => {
    const tick = 1_790_000_000_123;
    stat.parts = { ino: 1, mtimeMs: tick, ctimeMs: tick };
    writeFileSync(at("a"), "A");
    moveTo(tick + 49);
    const files = [at("a")];
    const marks = [filesMark(files), filesMark(files)];
    moveTo(tick + 50);
    marks.push(filesMark(files));
    expect(new Set(marks).size).toBe(3);
    expect(filesMark(files)).toBe(marks[2]);
  });
});
