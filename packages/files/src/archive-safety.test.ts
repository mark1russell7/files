import { seedOf } from "@mark1russell7/rigor-generators";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import fc from "fast-check";
import { describe, expect, expectTypeOf, it } from "vitest";

import { ArchiveStreamError, listZipEntries, listZipEntriesFrom, readZipEntries, streamZipEntry, streamZipEntryFrom, writeZipChunks, writeZipEntries, type ArchiveEntry, type ZipSource } from "./archive.ts";
import { crc32, tableCrc32 } from "./crc32.ts";

/** Faults of ZIP archives that are rare or hostile, and wrong arguments of a caller. */

const utf8 = (value: string): Uint8Array => new TextEncoder().encode(value);
const text = (value: Uint8Array | undefined): string => new TextDecoder().decode(value);
const viewOf = (bytes: Uint8Array): DataView => new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
const LOCAL = 30;
const CENTRAL = 46;

/** This function gives the offset of each central record of an archive with no ZIP64 records. */
function centralsOf(archive: Uint8Array): number[] {
  const view = viewOf(archive);
  const end = archive.length - 22;
  const offsets: number[] = [];
  let at = view.getUint32(end + 16, true);
  for (let left = view.getUint16(end + 10, true); left > 0; left--) {
    offsets.push(at);
    at += CENTRAL + view.getUint16(at + 28, true) + view.getUint16(at + 30, true) + view.getUint16(at + 32, true);
  }
  return offsets;
}

/** This function gives the result of each reader: `ok` or the kind of its error. */
function kinds(archive: Uint8Array, name: string): { read: string; list: string; stream: string } {
  const kind = (result: { ok: true } | { ok: false; error: { kind: string } }): string => (result.ok ? "ok" : result.error.kind);
  return { read: kind(readZipEntries(archive)), list: kind(listZipEntries(archive)), stream: kind(streamZipEntry(archive, name)) };
}

async function all(chunks: AsyncIterable<Uint8Array>): Promise<Uint8Array> {
  const parts: Uint8Array[] = [];
  for await (const chunk of chunks) parts.push(chunk);
  return new Uint8Array(Buffer.concat(parts));
}

describe("the bytes of an entry", () => {
  it("are a copy also when the archive is a Buffer, whose slice is a view", async () => {
    const archive = Buffer.from(writeZipEntries([{ name: "a", bytes: utf8("hello"), method: 0 }]));
    const before = new Uint8Array(archive);
    const read = readZipEntries(archive);
    if (!read.ok) throw new Error(read.error.message);
    read.entries[0]!.bytes.fill(0);
    const stream = streamZipEntry(archive, "a");
    if (!stream.ok) throw new Error(stream.error.message);
    for await (const chunk of stream.chunks) chunk.fill(0);
    expect(new Uint8Array(archive)).toEqual(before);
  });

  it("have a type that a Blob and a Response take", () => {
    expectTypeOf<ArchiveEntry["bytes"]>().toEqualTypeOf<Uint8Array<ArrayBuffer>>();
    expectTypeOf(writeZipEntries).returns.toEqualTypeOf<Uint8Array<ArrayBuffer>>();
  });
});

describe("the limits of a reader", () => {
  const archive = writeZipEntries([{ name: "a", bytes: utf8("hello") }]);

  it.each([Number.NaN, -1])("are a RangeError when they stop nothing: %s", (limit) => {
    for (const field of ["entries", "entryBytes", "totalBytes"] as const) {
      expect(() => readZipEntries(archive, { [field]: limit }), field).toThrow(RangeError);
    }
    expect(() => listZipEntries(archive, { entries: limit })).toThrow(RangeError);
    for (const field of ["entries", "entryBytes"] as const) expect(() => streamZipEntry(archive, "a", { [field]: limit }), field).toThrow(RangeError);
  });

  it("are a RangeError for a source too, as a rejection", async () => {
    const source: ZipSource = { size: archive.length, read: (offset, length) => Promise.resolve(archive.subarray(offset, offset + length)) };
    await expect(listZipEntriesFrom(source, { entries: Number.NaN })).rejects.toThrow(RangeError);
    const list = await listZipEntriesFrom(source);
    if (!list.ok) throw new Error(list.error.message);
    await expect((async () => streamZipEntryFrom(source, list.entries[0]!, { entryBytes: Number.NaN }))()).rejects.toThrow(RangeError);
  });

  it("can be 0 and can have no end", () => {
    expect(readZipEntries(archive, { entryBytes: 0 })).toMatchObject({ ok: false, error: { kind: "limit" } });
    expect(readZipEntries(archive, { entries: Infinity, entryBytes: Infinity, totalBytes: Infinity }).ok).toBe(true);
  });
});

describe("the name of an entry", () => {
  const one = (name: string) => () => writeZipEntries([{ name, bytes: new Uint8Array(0) }]);

  it("has at most 65,535 bytes of UTF-8", () => {
    expect(one("é".repeat(32_768))).toThrow(RangeError);
    const longest = `${"é".repeat(32_767)}a`;
    const list = listZipEntries(one(longest)());
    expect(list.ok && list.entries[0]?.name === longest).toBe(true);
  });

  it("has no backslash and no half of a surrogate pair, and the error names it", () => {
    expect(one("a\\b")).toThrow(/"a\\\\b".*Use "\/"/);
    expect(one("a\ud800")).toThrow(RangeError);
    expect(one("a\u{1f600}")).not.toThrow();
  });

  it("is in an archive one time, for the two writers", async () => {
    const entries = [{ name: "a", bytes: utf8("1") }, { name: "a", bytes: utf8("2") }];
    expect(() => writeZipEntries(entries)).toThrow(/two entries of the name "a"/);
    await expect(all(writeZipChunks(entries))).rejects.toThrow(RangeError);
  });
});

describe("an archive that two programs read in two ways", () => {
  /** An archive with the files `a` and `b`, after a change of the name `b`. */
  const renamed = (change: (archive: Uint8Array, centrals: number[]) => void): Uint8Array => {
    const archive = writeZipEntries([{ name: "a", bytes: utf8("one"), method: 0 }, { name: "b", bytes: utf8("two"), method: 0 }]);
    change(archive, centralsOf(archive));
    return archive;
  };
  const second = LOCAL + 1 + 3;

  it("is refused when two files have one name", () => {
    const archive = renamed((bytes, centrals) => {
      bytes[centrals[1]! + CENTRAL] = 0x61;
      bytes[second + LOCAL] = 0x61;
    });
    expect(kinds(archive, "a")).toEqual({ read: "bad-record", list: "bad-record", stream: "bad-record" });
  });

  it("is read when two folders have one name, which are the same folder", () => {
    const archive = writeZipEntries([{ name: "a/", bytes: new Uint8Array(0), method: 0 }, { name: "b/", bytes: new Uint8Array(0), method: 0 }, { name: "c", bytes: utf8("x") }]);
    archive[centralsOf(archive)[1]! + CENTRAL] = 0x61;
    archive[LOCAL + 2 + LOCAL] = 0x61;
    expect(kinds(archive, "c")).toEqual({ read: "ok", list: "ok", stream: "ok" });
  });

  it("is refused when the local header has another name, and the list does not read that header", () => {
    const archive = renamed((bytes) => {
      bytes[second + LOCAL] = 0x63;
    });
    expect(kinds(archive, "b")).toEqual({ read: "bad-record", list: "ok", stream: "bad-record" });
    expect(readZipEntries(archive)).toMatchObject({ error: { entry: "b" } });
  });
});

describe("two entries in the same bytes", () => {
  /** Each entry of this archive has the data of the last one, as in a zip bomb with no nested archive. */
  function bomb(count: number): Uint8Array {
    const entries = Array.from({ length: count }, (_, index) => ({ name: String(index).padStart(4, "0"), bytes: new Uint8Array(100_000) }));
    const archive = writeZipEntries(entries);
    const view = viewOf(archive);
    const centrals = centralsOf(archive);
    const last = centrals.at(-1)!;
    const end = view.getUint32(last + 42, true) + LOCAL + 4 + view.getUint32(last + 20, true);
    for (const at of centrals) {
      const local = view.getUint32(at + 42, true);
      // The stated data of each entry goes to the end of the data of the last one
      view.setUint32(at + 20, end - local - LOCAL - 4, true);
    }
    return archive;
  }

  it("are refused by each reader before it inflates them", () => {
    expect(kinds(bomb(50), "0000")).toEqual({ read: "bad-record", list: "bad-record", stream: "bad-record" });
  });

  it("are refused when two records name one local header", () => {
    const archive = writeZipEntries([{ name: "a", bytes: utf8("x") }, { name: "b", bytes: utf8("y") }]);
    const [, central] = centralsOf(archive);
    viewOf(archive).setUint32(central! + 42, 0, true);
    expect(kinds(archive, "a")).toEqual({ read: "bad-record", list: "bad-record", stream: "bad-record" });
  });

  it("are refused when only the extra field of a local header moves the data into the next entry", () => {
    const archive = writeZipEntries([{ name: "a", bytes: utf8("hello"), method: 0 }, { name: "b", bytes: utf8("hello"), method: 0 }]);
    viewOf(archive).setUint16(28, 4, true);
    expect(kinds(archive, "a")).toEqual({ read: "bad-record", list: "ok", stream: "bad-record" });
  });

  it("are refused for a record of a list too, in memory and from a source", async () => {
    const archive = writeZipEntries([{ name: "a", bytes: utf8("hello"), method: 0 }, { name: "b", bytes: utf8("hello"), method: 0 }]);
    viewOf(archive).setUint16(28, 4, true);
    const list = listZipEntries(archive);
    const [entry] = list.ok ? list.entries : [];
    const source: ZipSource = { size: archive.byteLength, read: async (offset, length) => archive.subarray(offset, offset + length) };
    const fromSource = await listZipEntriesFrom(source);
    const [other] = fromSource.ok ? fromSource.entries : [];
    for (const result of [streamZipEntry(archive, entry!), await streamZipEntryFrom(source, other!)]) expect(result).toMatchObject({ ok: false, error: { kind: "bad-record", entry: "a" } });
  });

  it("are not in an archive whose records are in another order than its data", () => {
    const archive = writeZipEntries([{ name: "a", bytes: utf8("one"), method: 0 }, { name: "b", bytes: utf8("two"), method: 0 }]);
    const [first, last] = centralsOf(archive);
    const swapped = archive.slice();
    swapped.set(archive.subarray(last, last! + CENTRAL + 1), first);
    swapped.set(archive.subarray(first, last), last);
    const read = readZipEntries(swapped);
    expect(read.ok && read.entries.map((entry) => [entry.name, text(entry.bytes)])).toEqual([["b", "two"], ["a", "one"]]);
  });
});

describe("the time of an entry", () => {
  const written = (time: string) => {
    const archive = writeZipEntries([{ name: "a", bytes: utf8("x"), method: 0, modified: new Date(time) }]);
    const list = listZipEntries(archive);
    return { archive, time: list.ok ? list.entries[0]?.modified?.toISOString() : undefined };
  };

  it("has the extended field until 2038-01-19, and after that the DOS time to 2107", () => {
    expect(written("2038-01-19T03:14:07Z").time).toBe("2038-01-19T03:14:07.000Z");
    expect(written("2038-01-19T03:14:09Z").time).toBe("2038-01-19T03:14:08.000Z");
    expect(written("2107-12-31T23:59:58Z").time).toBe("2107-12-31T23:59:58.000Z");
    expect(() => written("2108-01-01T00:00:00Z")).toThrow(RangeError);
    expect(() => written("no time")).toThrow(RangeError);
  });

  it("is before 1970 when the signed extended field of another program says so", () => {
    const { archive } = written("2026-11-23T20:15:31Z");
    const [central] = centralsOf(archive);
    viewOf(archive).setInt32(central! + CENTRAL + 1 + 5, -86_400, true);
    const list = listZipEntries(archive);
    expect(list.ok && list.entries[0]?.modified?.toISOString()).toBe("1969-12-31T00:00:00.000Z");
  });
});

describe("the error of an entry", () => {
  /** The deflate data of this entry starts with a block type that does not exist. */
  const broken = (): Uint8Array => {
    const archive = writeZipEntries([{ name: "a", bytes: utf8("hello ".repeat(20)) }]);
    archive[LOCAL + 1] = 0xff;
    return archive;
  };

  it("has the error of zlib as its cause", async () => {
    expect(readZipEntries(broken())).toMatchObject({ ok: false, error: { kind: "inflate", cause: { code: "Z_DATA_ERROR" } } });
    const stream = streamZipEntry(broken(), "a");
    if (!stream.ok) throw new Error(stream.error.message);
    const error: unknown = await all(stream.chunks).catch((cause: unknown) => cause);
    expect(error).toBeInstanceOf(ArchiveStreamError);
    expect(error).toMatchObject({ error: { kind: "inflate" }, cause: { code: "Z_DATA_ERROR" } });
  });

  it("has no field cause when zlib gave no error", () => {
    const archive = writeZipEntries([{ name: "a", bytes: utf8("x"), method: 0 }]);
    viewOf(archive).setUint32(centralsOf(archive)[0]! + 16, 1, true);
    const read = readZipEntries(archive);
    expect(read.ok ? {} : read.error).toEqual({ kind: "crc", message: expect.any(String), entry: "a" });
  });

  it("names the other bytes of an archive behind a prefix", () => {
    const archive = writeZipEntries([{ name: "a", bytes: utf8("x") }]);
    const read = readZipEntries(new Uint8Array(Buffer.concat([utf8("#!/bin/sh\n"), archive])));
    expect(read).toMatchObject({ ok: false, error: { kind: "bad-record", message: expect.stringContaining("before its first entry") } });
  });
});

describe("streamZipEntry with a record of the list", () => {
  it("gives the bytes of each entry, and does not read the directory again", async () => {
    const archive = writeZipEntries(Array.from({ length: 20 }, (_, index) => ({ name: `f${index}`, bytes: utf8(`content ${index}`.repeat(9)) })));
    const list = listZipEntries(archive);
    if (!list.ok) throw new Error(list.error.message);
    // With no directory, only the records of the list can find the entries
    archive.fill(0, centralsOf(archive)[0]);
    for (const [index, entry] of list.entries.entries()) {
      const stream = streamZipEntry(archive, entry);
      if (!stream.ok) throw new Error(stream.error.message);
      expect(text(await all(stream.chunks))).toBe(`content ${index}`.repeat(9));
    }
    expect(streamZipEntry(archive, "f0")).toMatchObject({ ok: false, error: { kind: expect.any(String) } });
  });
});

describe("crc32", () => {
  it("is the same from node:zlib and from the table, also in parts", () => {
    fc.assert(
      fc.property(fc.uint8Array({ maxLength: 300 }), fc.uint8Array({ maxLength: 300 }), (first, second) => {
        const whole = new Uint8Array([...first, ...second]);
        expect(crc32(whole)).toBe(tableCrc32(whole));
        expect(crc32(second, crc32(first))).toBe(crc32(whole));
        expect(tableCrc32(second, tableCrc32(first))).toBe(crc32(whole));
      }),
      { seed: seedOf("is the same from node") },
    );
  });
});

const hasPython = spawnSync("python3", ["-I", "-c", "import zipfile"]).status === 0;

/** The Python program writes an archive with `zipfile`: a deflated file, a stored file with a name in UTF-8, and a folder. */
const WRITE = "import sys, zipfile\nwith zipfile.ZipFile(sys.argv[1], 'w') as z:\n  z.writestr(zipfile.ZipInfo('dir/', (2026, 11, 23, 20, 15, 30)), '')\n  z.writestr('dir/text.txt', 'hello ' * 500, zipfile.ZIP_DEFLATED)\n  z.writestr('café.bin', b'\\x00\\x01\\x02', zipfile.ZIP_STORED)";

describe("an archive of another program", () => {
  it.skipIf(!hasPython)("is read with the names and the bytes that zipfile of Python wrote", () => {
    const folder = mkdtempSync(join(tmpdir(), "files-zip-"));
    try {
      const file = join(folder, "python.zip");
      const run = spawnSync("python3", ["-I", "-X", "utf8", "-c", WRITE, file], { encoding: "utf8" });
      expect([run.status, run.stderr]).toEqual([0, ""]);
      const read = readZipEntries(readFileSync(file), { folders: true });
      expect(read.ok && read.entries.map((entry) => [entry.name, entry.kind, entry.bytes.length])).toEqual([["dir/", "directory", 0], ["dir/text.txt", "file", 3000], ["café.bin", "file", 3]]);
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  });
});
