/**
 * ZIP64: the archives of two other programs, the records of sizes above 4 GiB, an archive with more than 65,535 entries, and each ZIP64
 * field that is not valid. A source with holes stands for an archive of many GiB, because no test can hold one.
 */

import { seedOf } from "@mark1russell7/rigor-generators";
import fc from "fast-check";
import { describe, expect, it } from "vitest";

import { listZipEntries, listZipEntriesFrom, readZipEntries, streamZipEntry, streamZipEntryFrom, writeZipEntries, type ZipSource, type ZipWriteEntry } from "./archive.ts";
import { crc32 } from "./crc32.ts";
import { centralHeader, dataDescriptor, endRecords, localHeader, type DataFields, type EntryFields } from "./zip-records.ts";

const utf8 = (value: string): Uint8Array => new TextEncoder().encode(value);
const text = (bytes: Uint8Array): string => new TextDecoder().decode(bytes);
const viewOf = (bytes: Uint8Array): DataView => new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
const GIB = 2 ** 30;

async function all(chunks: AsyncIterable<Uint8Array>): Promise<Uint8Array> {
  const parts: Uint8Array[] = [];
  for await (const chunk of chunks) parts.push(chunk);
  return new Uint8Array(Buffer.concat(parts));
}

/** This source gives the parts at their offsets, and zeros in each place with no part. */
function sourceWithHoles(parts: readonly { readonly at: number; readonly bytes: Uint8Array }[]): ZipSource {
  const size = Math.max(...parts.map(({ at, bytes }) => at + bytes.length));
  return {
    size,
    read: (offset, length) => {
      const out = new Uint8Array(length);
      for (const { at, bytes } of parts) {
        const start = Math.max(at, offset);
        const end = Math.min(at + bytes.length, offset + length);
        if (start < end) out.set(bytes.subarray(start - at, end - at), start - offset);
      }
      return Promise.resolve(out);
    },
  };
}

describe("the ZIP64 archives of other programs", () => {
  it.each([
    [
      "zipfile of Python, with force_zip64",
      "UEsDBC0AAAAIAI9Sn13Yt28A//////////8FABQAYS50eHQBABAAJAAAAAAAAAARAAAAAAAAAMtIzcnJV6jKLDAzUcjAwQYAUEsBAi0DLQAAAAgAj1KfXdi3bwARAAAAJAAAAAUAAAAAAAAAAAAAAKSBAAAAAGEudHh0UEsFBgAAAAABAAEAMwAAAEgAAAAAAA==",
      "a.txt",
      "hello zip64 ".repeat(3),
    ],
    [
      "zip of Info-ZIP to a pipe, with a descriptor of 64 bits",
      "UEsDBC0ACAAIAE8JIV4AAAAA//////////8BABQALQEAEAAAAAAAAAAAAAAAAAAAAAAASyvKz1VIVCjILEjlSsPBBgBQSwcImDlafxEAAAAAAAAAJAAAAAAAAABQSwECHgMtAAgACABPCSFemDlafxEAAAAkAAAAAQAAAAAAAAABAAAAgBEAAAAALVBLBQYAAAAAAQABAC8AAABcAAAAAAA=",
      "-",
      "from a pipe\n".repeat(3),
    ],
    [
      "zip of Info-ZIP with -fz, with a ZIP64 end record",
      "UEsDBC0AAAAIAE8JIV6YOVp///////////8BABQALQEAEAAkAAAAAAAAABEAAAAAAAAASyvKz1VIVCjILEjlSsPBBgBQSwECHgMtAAAACABPCSFemDlafxEAAAD/////AQAMAAAAAAABAAAAgBEAAAAALQEACAAkAAAAAAAAAFBLBgYsAAAAAAAAAB4DLQAAAAAAAAAAAAEAAAAAAAAAAQAAAAAAAAA7AAAAAAAAAEQAAAAAAAAAUEsGBwAAAAB/AAAAAAAAAAEAAABQSwUGAAAAAAEAAQA7AAAA/////wAA",
      "-",
      "from a pipe\n".repeat(3),
    ],
  ])("are read: %s", async (_program, base64, name, content) => {
    const archive = new Uint8Array(Buffer.from(base64, "base64"));
    const read = readZipEntries(archive);
    expect(read.ok && read.entries.map((entry) => [entry.name, text(entry.bytes)])).toEqual([[name, content]]);
    const stream = streamZipEntry(archive, name);
    expect(stream.ok && text(await all(stream.chunks))).toBe(content);
  });
});

const entry = fc.record<ZipWriteEntry>({
  name: fc.string({ minLength: 1, maxLength: 12 }).filter((name) => !name.endsWith("/") && !name.includes("\\")),
  bytes: fc.uint8Array({ maxLength: 300 }),
  method: fc.constantFrom<0 | 8>(0, 8),
  mode: fc.option(fc.integer({ min: 0, max: 0o7777 }), { nil: null }),
  modified: fc.option(fc.integer({ min: 0, max: 0x7fffffff }).map((seconds) => new Date(seconds * 1000)), { nil: null }),
});

describe("the option zip64", () => {
  it("gives an archive with ZIP64 records that reads back as the archive without them", () => {
    fc.assert(
      fc.property(fc.uniqueArray(entry, { maxLength: 6, selector: (each) => each.name }), (entries) => {
        const wide = writeZipEntries(entries, { zip64: "always" });
        expect(readZipEntries(wide)).toEqual(readZipEntries(writeZipEntries(entries)));
        const end = viewOf(wide).byteLength - 22;
        expect(viewOf(wide).getUint32(end - 20, true)).toBe(0x07064b50);
        expect([viewOf(wide).getUint16(end + 10, true), viewOf(wide).getUint32(end + 12, true), viewOf(wide).getUint32(end + 16, true)]).toEqual([0xffff, 0xffffffff, 0xffffffff]);
      }),
      { seed: seedOf("gives an archive with ZIP64 records that reads back as the archive without them") },
    );
  });

  it("writes the ZIP64 end record by itself at 65,535 entries, and reads that many", () => {
    const name = (index: number): string => index.toString(36);
    for (const count of [0xfffe, 0xffff, 0x10001]) {
      const archive = writeZipEntries(Array.from({ length: count }, (_, index) => ({ name: name(index), bytes: new Uint8Array(0), method: 0 as const })));
      expect(viewOf(archive).getUint32(archive.length - 42, true) === 0x07064b50, String(count)).toBe(count >= 0xffff);
      const list = listZipEntries(archive, { entries: count });
      expect(list.ok && list.entries.length).toBe(count);
      expect(list.ok && list.entries.at(-1)?.name).toBe(name(count - 1));
      expect(listZipEntries(archive, { entries: count - 1 })).toMatchObject({ ok: false, error: { kind: "limit" } });
    }
  });

  it("reads 65,535 entries of a program that writes no ZIP64 record for them", () => {
    const archive = writeZipEntries(Array.from({ length: 0xffff }, (_, index) => ({ name: index.toString(36), bytes: new Uint8Array(0), method: 0 as const })));
    const end = archive.length - 22;
    const start = Number(viewOf(archive).getBigUint64(end - 20 - 56 + 48, true));
    const classic = new Uint8Array(Buffer.concat([archive.subarray(0, end - 76), archive.subarray(end)]));
    viewOf(classic).setUint32(end - 76 + 12, end - 76 - start, true);
    viewOf(classic).setUint32(end - 76 + 16, start, true);
    const list = listZipEntries(classic);
    expect(list.ok && list.entries.length).toBe(0xffff);
  });
});

describe("an archive of more than 4 GiB", () => {
  const fields = (name: string, offset: number, method: 0 | 8 = 0): EntryFields => ({ name: utf8(name), method, dosTime: 0, dosDate: 0, seconds: undefined, external: 0, descriptor: false, offset });
  const small = utf8("the small entry after the large one");
  const smallData: DataFields = { crc: crc32(small), compressedSize: small.length, size: small.length };

  it("has its true sizes and offsets in the list, and gives the entry after 4 GiB", async () => {
    const large: DataFields = { crc: 7, compressedSize: 5 * GIB, size: 5 * GIB };
    const first = localHeader(fields("large", 0), large, false);
    const secondAt = first.length + large.size;
    const second = localHeader(fields("small", secondAt), smallData, false);
    const directoryAt = secondAt + second.length + small.length;
    const directory = Buffer.concat([centralHeader(fields("large", 0), large, false), centralHeader(fields("small", secondAt), smallData, false)]);
    const source = sourceWithHoles([
      { at: 0, bytes: first },
      { at: secondAt, bytes: second },
      { at: secondAt + second.length, bytes: small },
      { at: directoryAt, bytes: directory },
      { at: directoryAt + directory.length, bytes: endRecords(2, directory.length, directoryAt, false) },
    ]);
    const list = await listZipEntriesFrom(source);
    if (!list.ok) throw new Error(list.error.message);
    expect(list.entries.map(({ name, size, compressedSize, offset }) => ({ name, size, compressedSize, offset }))).toEqual([
      { name: "large", size: 5 * GIB, compressedSize: 5 * GIB, offset: 0 },
      { name: "small", size: small.length, compressedSize: small.length, offset: secondAt },
    ]);
    const stream = await streamZipEntryFrom(source, list.entries[1]!);
    expect(stream.ok && text(await all(stream.chunks))).toBe(text(small));
    expect(await streamZipEntryFrom(source, list.entries[0]!)).toMatchObject({ ok: false, error: { kind: "limit", entry: "large" } });
    const open = await streamZipEntryFrom(source, list.entries[0]!, { entryBytes: 5 * GIB });
    expect(open.ok).toBe(true);
  });

  it("refuses deflate data of 4 GiB or more in readZipEntries, which one call of zlib does not take", () => {
    const archive = (compressedSize: number): Uint8Array => {
      const directory = centralHeader(fields("large", 0, 8), { crc: 0, compressedSize, size: 5 }, false);
      return Buffer.concat([directory, endRecords(1, directory.length, 0, false)]);
    };
    const refused = readZipEntries(archive(4 * GIB));
    expect(refused).toMatchObject({ ok: false, error: { kind: "limit", entry: "large", message: expect.stringContaining("streamZipEntry") } });
    // One byte less passes this check, and the archive has no local header
    expect(readZipEntries(archive(4 * GIB - 1))).toMatchObject({ ok: false, error: { kind: "bad-record" } });
  });

  it("keeps each value under the limit in its own field, and moves each other one", () => {
    const MAX = 0xffffffff;
    /** This function gives the three values of 32 bits of a central record, and the values of its ZIP64 field. */
    const central = (size: number, compressedSize: number, offset: number): { own: number[]; wide: number[]; needs: number } => {
      const bytes = centralHeader(fields("a", offset, 8), { crc: 1, compressedSize, size }, false);
      const view = viewOf(bytes);
      const extra = view.getUint16(30, true);
      const wide = Array.from({ length: extra === 0 ? 0 : (extra - 4) / 8 }, (_, index) => Number(view.getBigUint64(46 + 1 + 4 + 8 * index, true)));
      return { own: [view.getUint32(24, true), view.getUint32(20, true), view.getUint32(42, true)], wide, needs: view.getUint16(6, true) };
    };
    expect(central(MAX - 1, MAX - 1, MAX - 1)).toEqual({ own: [MAX - 1, MAX - 1, MAX - 1], wide: [], needs: 20 });
    expect(central(MAX, 5, 6)).toEqual({ own: [MAX, 5, 6], wide: [MAX], needs: 45 });
    expect(central(5, MAX + 1, 6)).toEqual({ own: [5, MAX, 6], wide: [MAX + 1], needs: 45 });
    expect(central(5, 6, MAX)).toEqual({ own: [5, 6, MAX], wide: [MAX], needs: 45 });
    expect(central(9 * GIB, 8 * GIB, 7 * GIB)).toEqual({ own: [MAX, MAX, MAX], wide: [9 * GIB, 8 * GIB, 7 * GIB], needs: 45 });
  });

  it("has the two sizes in the local header when one of them is too large, and 64 bits in each descriptor", () => {
    const MAX = 0xffffffff;
    const local = (size: number, compressedSize: number): DataView => viewOf(localHeader(fields("a", 0), { crc: 1, size, compressedSize }, false));
    expect([local(MAX - 1, MAX - 1).getUint32(22, true), local(MAX - 1, MAX - 1).getUint16(28, true)]).toEqual([MAX - 1, 0]);
    for (const [size, compressedSize] of [[MAX, 5], [5, MAX]] as const) {
      const view = local(size, compressedSize);
      expect([view.getUint32(18, true), view.getUint32(22, true), view.getUint16(28, true)]).toEqual([MAX, MAX, 20]);
      expect([view.getBigUint64(35, true), view.getBigUint64(43, true)]).toEqual([BigInt(size), BigInt(compressedSize)]);
      const descriptor = viewOf(dataDescriptor({ crc: 1, size, compressedSize }));
      expect([descriptor.byteLength, descriptor.getBigUint64(8, true), descriptor.getBigUint64(16, true)]).toEqual([24, BigInt(compressedSize), BigInt(size)]);
    }
    // The header of a stream is written before its sizes are known, so it has the ZIP64 field for each size
    expect(viewOf(localHeader(fields("a", 0), undefined, false)).getUint16(28, true)).toBe(20);
    expect(dataDescriptor({ crc: 1, size: 1, compressedSize: 1 })).toHaveLength(24);
  });

  it("has the ZIP64 end record from the first value that needs it", () => {
    const MAX = 0xffffffff;
    expect([endRecords(0xfffe, MAX - 1, MAX - 1, false).length, endRecords(0xffff, 0, 0, false).length, endRecords(0, MAX, 0, false).length, endRecords(0, 0, MAX, false).length]).toEqual([22, 98, 98, 98]);
  });
});

describe("a ZIP64 record that is not valid", () => {
  const archive = writeZipEntries([{ name: "a", bytes: utf8("hello"), method: 0 }], { zip64: "always" });
  const end = archive.length - 22;
  const at = { end, locator: end - 20, record: end - 76, central: end - 76 - (46 + 1 + 28), extra: end - 76 - 28 };

  /** This function gives the kind of the error of each reader after a change, or `ok`. The readers of bytes and of a source must agree. */
  async function kindAfter(change: (view: DataView) => void): Promise<string> {
    const copy = archive.slice();
    change(viewOf(copy));
    const kind = (result: { ok: true } | { ok: false; error: { kind: string } }): string => (result.ok ? "ok" : result.error.kind);
    const kinds = new Set([kind(readZipEntries(copy)), kind(listZipEntries(copy)), kind(streamZipEntry(copy, "a")), kind(await listZipEntriesFrom(sourceWithHoles([{ at: 0, bytes: copy }])))]);
    return [...kinds].join(" ");
  }

  it("is not in the archive of these tests before the change", async () => {
    expect(await kindAfter(() => undefined)).toBe("ok");
  });

  it.each<[name: string, kind: string, change: (view: DataView) => void]>([
    ["the signature of the locator is wrong, so the end record has no ZIP64 record", "zip64", (view) => view.setUint32(at.locator, 0, true)],
    ["the locator names a second disk", "multi-disk", (view) => view.setUint32(at.locator + 4, 1, true)],
    ["the locator counts two disks", "multi-disk", (view) => view.setUint32(at.locator + 16, 2, true)],
    ["the locator names a place past itself", "zip64", (view) => view.setBigUint64(at.locator + 8, 2n ** 63n, true)],
    ["the locator names a place with no record", "zip64", (view) => view.setBigUint64(at.locator + 8, 0n, true)],
    ["the size of the record does not reach the locator", "zip64", (view) => view.setBigUint64(at.record + 4, 43n, true)],
    ["the record is on a second disk", "multi-disk", (view) => view.setUint32(at.record + 16, 1, true)],
    ["the directory is on a second disk", "multi-disk", (view) => view.setUint32(at.record + 20, 1, true)],
    ["the count of the disk differs", "multi-disk", (view) => view.setBigUint64(at.record + 24, 2n, true)],
    ["the directory is larger than the archive", "truncated", (view) => view.setBigUint64(at.record + 40, 2n ** 62n, true)],
    ["the directory is smaller than its records", "bad-record", (view) => view.setBigUint64(at.record + 40, 1n, true)],
    ["the directory starts past the archive", "truncated", (view) => view.setBigUint64(at.record + 48, 2n ** 64n - 1n, true)],
    ["the end record has a different count", "bad-record", (view) => view.setUint16(at.end + 10, 2, true)],
    ["the end record has a different count of the disk", "bad-record", (view) => view.setUint16(at.end + 8, 2, true)],
    ["the end record has a different disk", "bad-record", (view) => view.setUint16(at.end + 4, 2, true)],
    ["the end record has a different disk of the directory", "bad-record", (view) => view.setUint16(at.end + 6, 2, true)],
    ["the end record has a different size", "bad-record", (view) => view.setUint32(at.end + 12, 2, true)],
    ["the end record has a different offset", "bad-record", (view) => view.setUint32(at.end + 16, 2, true)],
    ["the entry has no ZIP64 field", "zip64", (view) => view.setUint16(at.extra, 9, true)],
    ["the ZIP64 field of the entry is too short", "zip64", (view) => view.setUint16(at.extra + 2, 16, true)],
    ["the ZIP64 field goes past the extra fields", "zip64", (view) => view.setUint16(at.extra + 2, 25, true)],
    ["the offset of the entry is above 2 ** 53", "zip64", (view) => view.setBigUint64(at.extra + 20, 2n ** 53n, true)],
  ])("gives one error in each reader: %s", async (_name, kind, change) => {
    expect(await kindAfter(change)).toBe(kind);
  });

  it("is no fault of an end record with the true values, or with the values 0xffff of its disks", async () => {
    const central = viewOf(archive).getBigUint64(at.record + 48, true);
    const trueValues = (view: DataView): void => {
      view.setUint16(at.end + 8, 1, true);
      view.setUint16(at.end + 10, 1, true);
      view.setUint32(at.end + 12, at.record - Number(central), true);
      view.setUint32(at.end + 16, Number(central), true);
    };
    expect(await kindAfter(trueValues)).toBe("ok");
    expect(await kindAfter((view) => [4, 6].forEach((field) => view.setUint16(at.end + field, 0xffff, true)))).toBe("ok");
  });

  it("gives a result and no throw after a change of bytes, the same from bytes and from a source", async () => {
    const from = at.central;
    const changes = fc.array(fc.tuple(fc.integer({ min: from, max: archive.length - 1 }), fc.constantFrom(0, 1, 2, 0x7f, 0xff)), { minLength: 1, maxLength: 4 });
    await fc.assert(
      fc.asyncProperty(changes, async (bytes) => {
        const copy = archive.slice();
        for (const [index, value] of bytes) copy[index] = value;
        const list = listZipEntries(copy);
        expect(await listZipEntriesFrom(sourceWithHoles([{ at: 0, bytes: copy }]))).toEqual(list);
        readZipEntries(copy);
      }),
      { numRuns: 500, seed: seedOf("gives a result and no throw after a change of bytes") },
    );
  });
});
