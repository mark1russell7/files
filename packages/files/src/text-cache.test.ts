import { mkdtempSync, readFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cacheBytesFor, DEFAULT_CACHE_BYTES, FileTextCache, filesMark } from "./text-cache.ts";

/** A step that the next read of a file does after its read, as a second program that writes at that time. */
const between = vi.hoisted(() => ({ step: undefined as (() => void) | undefined }));

vi.mock("node:fs", async (load) => {
  const fs = await load<typeof import("node:fs")>();
  return {
    ...fs,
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
  rmSync(root, { recursive: true, force: true });
});

/** One fixed time in whole seconds, so two files have the same write time. */
const T = 1_790_000_000;

/** This function writes a file with a temporary file and a rename. The file gets the write time `T`. */
function replaceWithSameTime(file: string, text: string): void {
  writeFileSync(`${file}.tmp`, text);
  utimesSync(`${file}.tmp`, T, T);
  renameSync(`${file}.tmp`, file);
}

describe("FileTextCache", () => {
  it("reads an unchanged file one time, and then gives its text from memory", () => {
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

  it("keeps no entry when the file changes during the read", () => {
    writeFileSync(at("a"), "old");
    const cache = new FileTextCache();
    between.step = () => writeFileSync(at("a"), "longer");
    expect(cache.read(at("a")).text).toBe("old");
    expect(cache.counts()).toMatchObject({ entries: 0, bytes: 0 });
    expect(cache.read(at("a")).text).toBe("longer");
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
    const cache = new FileTextCache(10);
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

  it("gives a file larger than the limit, removes no other entry for it, and keeps it out of memory", () => {
    const cache = new FileTextCache(5);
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
      fc.record({ kind: fc.constant("write" as const), name, text: fc.string({ maxLength: 8 }) }),
      fc.record({ kind: fc.constant("read" as const), name }),
      fc.record({ kind: fc.constant("forget" as const), name }),
      fc.record({ kind: fc.constant("clear" as const) }),
    );
    fc.assert(
      fc.property(fc.array(step, { maxLength: 30 }), fc.integer({ min: 0, max: 20 }), (steps, limit) => {
        for (const file of ["a", "b", "c"]) replaceWithSameTime(at(file), file);
        const cache = new FileTextCache(limit);
        for (const one of steps) {
          if (one.kind === "write") replaceWithSameTime(at(one.name), one.text);
          else if (one.kind === "read") expect(cache.read(at(one.name)).text).toBe(readFileSync(at(one.name), "utf8"));
          else if (one.kind === "forget") cache.forget(at(one.name));
          else cache.clear();
          const { bytes, entries } = cache.counts();
          expect(bytes).toBeLessThanOrEqual(limit);
          expect(bytes).toBeGreaterThanOrEqual(0);
          if (entries === 0) expect(bytes).toBe(0);
        }
      }),
      { numRuns: 60 },
    );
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
    const cache = new FileTextCache(10);
    for (const name of ["a", "b"]) writeFileSync(at(name), "1234567");
    cache.read(at("a"));
    cache.fit(100);
    expect(cache.maxBytes).toBe(cacheBytesFor(100));
    cache.read(at("b"));
    expect(cache.counts()).toMatchObject({ entries: 2, evictions: 0 });
  });
});

describe("filesMark", () => {
  it("is the same with no change, and another one after a write, a new file and a removed file", () => {
    replaceWithSameTime(at("a"), "one");
    const files = [at("a"), at("b")];
    const marks = [filesMark(files)];
    expect(filesMark(files)).toBe(marks[0]);
    expect(marks[0]).toContain(`${at("b")} absent`);
    replaceWithSameTime(at("a"), "two");
    marks.push(filesMark(files));
    replaceWithSameTime(at("b"), "x");
    marks.push(filesMark(files));
    rmSync(at("a"));
    marks.push(filesMark(files));
    expect(new Set(marks).size).toBe(4);
    expect(filesMark([])).toBe("");
  });
});
