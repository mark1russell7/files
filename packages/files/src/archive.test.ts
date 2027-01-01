import { seedOf } from "@mark1russell7/rigor-generators";
import { deflateRawSync } from "node:zlib";

import fc from "fast-check";
import { describe, expect, it } from "vitest";

import {
  ARCHIVE_ERROR_KINDS,
  ArchiveStreamError,
  DEFAULT_ARCHIVE_LIMITS,
  DEFAULT_ZIP_STREAM_LIMITS,
  crc32,
  listZipEntries,
  readZipEntries,
  streamZipEntry,
  writeZipEntries,
  type ArchiveResult,
  type ZipStreamLimits,
  type ZipWriteEntry,
} from "./archive.ts";

/** One file for the test writer. */
interface TestFile {
  readonly name: string;
  readonly bytes: Uint8Array;
  /** The method: 0 (stored) or 8 (deflate), or another number for a test of an unknown method. */
  readonly method?: number;
  readonly flags?: number;
  /** A size for the central directory that is not the real size. */
  readonly declaredSize?: number;
  readonly crc?: number;
  readonly dosDate?: number;
  readonly dosTime?: number;
  /** The seconds since the epoch of an extended timestamp field. */
  readonly unixTime?: number;
}

const utf8 = new TextEncoder();

/** This function writes a ZIP archive of `files`, with an archive comment. It is the reference of the round trip. */
function writeZip(files: readonly TestFile[], comment = ""): Uint8Array {
  const locals: Uint8Array[] = [];
  const centrals: Uint8Array[] = [];
  let offset = 0;
  for (const file of files) {
    const method = file.method ?? 8;
    const name = utf8.encode(file.name);
    const data = method === 8 ? new Uint8Array(deflateRawSync(file.bytes)) : file.bytes;
    const crc = file.crc ?? crc32(file.bytes);
    const size = file.declaredSize ?? file.bytes.byteLength;
    const flags = file.flags ?? 0x0800;
    const extra = new Uint8Array(file.unixTime === undefined ? 0 : 9);
    if (file.unixTime !== undefined) {
      const e = new DataView(extra.buffer);
      e.setUint16(0, 0x5455, true);
      e.setUint16(2, 5, true);
      e.setUint8(4, 1);
      e.setUint32(5, file.unixTime, true);
    }
    const local = new Uint8Array(30 + name.length + data.length);
    const l = new DataView(local.buffer);
    l.setUint32(0, 0x04034b50, true);
    l.setUint16(4, 20, true);
    l.setUint16(6, flags, true);
    l.setUint16(8, method, true);
    l.setUint16(10, file.dosTime ?? 0, true);
    l.setUint16(12, file.dosDate ?? 0x21, true);
    l.setUint32(14, crc, true);
    l.setUint32(18, data.length, true);
    l.setUint32(22, size, true);
    l.setUint16(26, name.length, true);
    local.set(name, 30);
    local.set(data, 30 + name.length);
    const central = new Uint8Array(46 + name.length + extra.length);
    const c = new DataView(central.buffer);
    c.setUint32(0, 0x02014b50, true);
    c.setUint16(4, 20, true);
    c.setUint16(6, 20, true);
    c.setUint16(8, flags, true);
    c.setUint16(10, method, true);
    c.setUint16(12, file.dosTime ?? 0, true);
    c.setUint16(14, file.dosDate ?? 0x21, true);
    c.setUint32(16, crc, true);
    c.setUint32(20, data.length, true);
    c.setUint32(24, size, true);
    c.setUint16(28, name.length, true);
    c.setUint16(30, extra.length, true);
    c.setUint32(42, offset, true);
    central.set(name, 46);
    central.set(extra, 46 + name.length);
    locals.push(local);
    centrals.push(central);
    offset += local.length;
  }
  const commentBytes = utf8.encode(comment);
  const centralSize = centrals.reduce((sum, part) => sum + part.length, 0);
  const end = new Uint8Array(22 + commentBytes.length);
  const e = new DataView(end.buffer);
  e.setUint32(0, 0x06054b50, true);
  e.setUint16(8, files.length, true);
  e.setUint16(10, files.length, true);
  e.setUint32(12, centralSize, true);
  e.setUint32(16, offset, true);
  e.setUint16(20, commentBytes.length, true);
  end.set(commentBytes, 22);
  return concat([...locals, ...centrals, end]);
}

function concat(parts: readonly Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

function errorKind(result: ArchiveResult): string {
  return result.ok ? "ok" : result.error.kind;
}

const text = (value: string): Uint8Array => utf8.encode(value);

describe("crc32", () => {
  it("gives the check value of the standard", () => {
    expect(crc32(text("123456789"))).toBe(0xcbf43926);
    expect(crc32(new Uint8Array(0))).toBe(0);
  });
});

/** An archive of `zip -X -y` (Info-ZIP 3.0 on Linux): a name with no UTF-8 flag, a program, a symbolic link and a folder. */
const INFO_ZIP = Buffer.from(
  "UEsDBAoAAAAAAIMYIlysKpPYAgAAAAIAAAAJAAAAY2Fmw6kudHh0aGlQSwMECgAAAAAAgxgiXB2d+wQKAAAACgAAAAYAAABydW4uc2gjIS9iaW4vc2gKUEsDBAoAAAAAAIMYIlwKuR8pCwAAAAsAAAAEAAAAbGluay9ldGMvcGFzc3dkUEsDBAoAAAAAAIMYIlwAAAAAAAAAAAAAAAAEAAAAZGlyL1BLAQIeAwoAAAAAAIMYIlysKpPYAgAAAAIAAAAJAAAAAAAAAAEAAACkgQAAAABjYWbDqS50eHRQSwECHgMKAAAAAACDGCJcHZ37BAoAAAAKAAAABgAAAAAAAAABAAAA7YEpAAAAcnVuLnNoUEsBAh4DCgAAAAAAgxgiXAq5HykLAAAACwAAAAQAAAAAAAAAAAAAAP+hVwAAAGxpbmtQSwECHgMKAAAAAACDGCJcAAAAAAAAAAAAAAAABAAAAAAAAAAAABAA/UGEAAAAZGlyL1BLBQYAAAAABAAEAM8AAACmAAAAAAA=",
  "base64",
);

/** This function gives the names of an archive, or the kind of its error. */
function names(bytes: Uint8Array): string[] {
  const result = readZipEntries(bytes);
  return result.ok ? result.entries.map((entry) => entry.name) : [result.error.kind];
}

describe("readZipEntries", () => {
  const files = fc.uniqueArray(
    fc.record({
      name: fc.stringMatching(/^[a-z0-9_.é中-]{1,12}(\/[a-z0-9_.-]{1,8}){0,2}$/),
      bytes: fc.oneof(fc.uint8Array({ maxLength: 2000 }), fc.string({ maxLength: 500 }).map(text)),
      method: fc.constantFrom(0, 8),
    }),
    { selector: (file) => file.name, maxLength: 8 },
  );

  it("reads back each archive that the reference writer makes", () => {
    fc.assert(
      fc.property(files, fc.string({ maxLength: 40 }), (input, comment) => {
        const result = readZipEntries(writeZip(input, comment));
        expect(result.ok).toBe(true);
        if (!result.ok) return;
        expect(result.entries.map((entry) => entry.name)).toEqual(input.map((file) => file.name));
        result.entries.forEach((entry, index) => expect(Buffer.from(entry.bytes).equals(Buffer.from(input[index]!.bytes))).toBe(true));
      }),
      { seed: seedOf("reads back each archive that the reference writer makes") },
    );
  });

  it("never throws, and gives a known kind of error, for each prefix and each changed byte", () => {
    fc.assert(
      fc.property(files, fc.nat(), fc.nat(), fc.integer({ min: 1, max: 255 }), (input, cut, at, xor) => {
        const archive = writeZip(input);
        const prefix = archive.subarray(0, cut % archive.length);
        const prefixResult = readZipEntries(prefix);
        expect(prefixResult.ok).toBe(false);
        const changed = archive.slice();
        changed[at % changed.length]! ^= xor;
        const changedResult = readZipEntries(changed);
        if (!changedResult.ok) expect(ARCHIVE_ERROR_KINDS).toContain(changedResult.error.kind);
      }),
      { seed: seedOf("never throws") },
    );
  });

  it("never throws on random bytes", () => {
    fc.assert(fc.property(fc.uint8Array({ maxLength: 300 }), (bytes) => {
      expect(readZipEntries(bytes).ok).toBe(false);
    }), { seed: seedOf("never throws on random bytes") });
  });

  it("reads an archive that is a view into a larger buffer", () => {
    const archive = writeZip([{ name: "a.txt", bytes: text("abc") }]);
    const larger = new Uint8Array(archive.length + 10);
    larger.set(archive, 5);
    const result = readZipEntries(larger.subarray(5, 5 + archive.length));
    expect(result.ok && new TextDecoder().decode(result.entries[0]!.bytes)).toBe("abc");
  });

  it("does not give folder entries", () => {
    const result = readZipEntries(writeZip([{ name: "dir/", bytes: new Uint8Array(0), method: 0 }, { name: "dir/a", bytes: text("x") }]));
    expect(result.ok && result.entries.map((entry) => entry.name)).toEqual(["dir/a"]);
  });

  it("reads the time from the extended timestamp, or else the DOS time as UTC", () => {
    const dosDate = ((2026 - 1980) << 9) | (11 << 5) | 23;
    const dosTime = (20 << 11) | (15 << 5) | (30 / 2);
    const result = readZipEntries(
      writeZip([
        { name: "unix", bytes: text("1"), unixTime: 1_763_928_000, dosDate, dosTime },
        { name: "dos", bytes: text("2"), dosDate, dosTime },
        { name: "none", bytes: text("3"), dosDate: 0, dosTime: 0 },
      ]),
    );
    expect(result.ok && result.entries.map((entry) => entry.modified?.toISOString() ?? null)).toEqual([
      new Date(1_763_928_000_000).toISOString(),
      "2026-11-23T20:15:30.000Z",
      null,
    ]);
  });

  it("reads a name with no UTF-8 flag as UTF-8, or as code page 437 when the bytes are not UTF-8", () => {
    const archive = writeZip([{ name: "café", bytes: text("x"), flags: 0 }]);
    expect(names(archive)).toEqual(["café"]);
    // One byte of code page 437 for each letter: é, ä, ß and a line of a box
    const dos = Buffer.from(writeZip([{ name: "1234", bytes: text("x"), flags: 0 }]));
    for (let at = dos.indexOf("1234"); at >= 0; at = dos.indexOf("1234", at)) dos.set([0x82, 0x84, 0xe1, 0xc4], at);
    expect(names(dos)).toEqual(["éäß─"]);
    // The bytes 0x80 to 0xff give 128 different characters
    const all = Buffer.from(writeZip([{ name: "n".repeat(128), bytes: text("x"), flags: 0 }]));
    for (let at = all.indexOf("nnn"); at >= 0; at = all.indexOf("nnn", at)) for (let i = 0; i < 128; i++) all[at + i] = 0x80 + i;
    const read = names(all)[0]!;
    expect([new Set(read).size, read.length, read[0], read[127]]).toEqual([128, 128, "Ç", "\u00a0"]);
  });

  it("reads the names, the kinds and the modes that Info-ZIP writes", () => {
    const result = readZipEntries(INFO_ZIP, { folders: true });
    expect(result.ok && result.entries.map((entry) => [entry.name, entry.kind, entry.mode, entry.linkTarget])).toEqual([
      ["café.txt", "file", 0o644, null],
      ["run.sh", "file", 0o755, null],
      ["link", "symlink", 0o777, "/etc/passwd"],
      ["dir/", "directory", 0o775, null],
    ]);
    // Without the option, the folder is not in the result
    expect(names(INFO_ZIP)).toEqual(["café.txt", "run.sh", "link"]);
    const list = listZipEntries(INFO_ZIP, { folders: true });
    expect(list.ok && list.entries.map((entry) => [entry.kind, entry.mode])).toEqual([["file", 0o644], ["file", 0o755], ["symlink", 0o777], ["directory", 0o775]]);
  });

  it("gives the kind of a special file, of a folder of DOS and of an entry with no attributes", () => {
    const withAttributes = (name: string, external: number): string => {
      const archive = Buffer.from(writeZip([{ name, bytes: text("x") }]));
      archive.writeUInt32LE(external >>> 0, archive.indexOf("PK\u0001\u0002") + 38);
      const result = listZipEntries(archive);
      return result.ok ? `${result.entries[0]!.kind} ${result.entries[0]!.mode?.toString(8) ?? null}` : result.error.kind;
    };
    // A folder with no bytes is a folder entry, also with no slash at the end of its name
    const folder = Buffer.from(writeZip([{ name: "dir", bytes: text("") }]));
    folder.writeUInt32LE((0o040755 * 0x10000) >>> 0, folder.indexOf("PK\u0001\u0002") + 38);
    expect(names(folder)).toEqual([]);
    const shown = readZipEntries(folder, { folders: true });
    expect(shown.ok && shown.entries.map((entry) => `${entry.name} ${entry.kind}`)).toEqual(["dir directory"]);
    expect(withAttributes("a", 0)).toBe("file null");
    expect(withAttributes("a", 0x20)).toBe("file null");
    expect(withAttributes("a", 0x10)).toBe("directory null");
    expect(withAttributes("a", 0o020644 * 0x10000)).toBe("other 644");
    expect(withAttributes("a", 0o010600 * 0x10000)).toBe("other 600");
    expect(withAttributes("a", 0o104755 * 0x10000)).toBe("file 4755");
  });

  describe("an archive whose directory does not agree with its records", () => {
    /** The archive with one more record in the directory than `count` tells. */
    const files = [{ name: "seen", bytes: text("a") }, { name: "hidden", bytes: text("b") }];
    const all = [readZipEntries, listZipEntries, (bytes: Uint8Array) => streamZipEntry(bytes, "seen")] as const;
    const kinds = (bytes: Uint8Array): string[] => all.map((read) => { const result = read(bytes); return result.ok ? "ok" : result.error.kind; });

    it("refuses a count that is smaller than the records", () => {
      const archive = Buffer.from(writeZip(files));
      expect(kinds(archive)).toEqual(["ok", "ok", "ok"]);
      const end = archive.length - 22;
      archive.writeUInt16LE(1, end + 8);
      archive.writeUInt16LE(1, end + 10);
      expect(kinds(archive)).toEqual(["bad-record", "bad-record", "bad-record"]);
    });

    it("refuses a size of the directory that is smaller than the records", () => {
      const archive = Buffer.from(writeZip(files));
      const end = archive.length - 22;
      archive.writeUInt16LE(1, end + 8);
      archive.writeUInt16LE(1, end + 10);
      archive.writeUInt32LE(46 + 4, end + 12);
      expect(kinds(archive)).toEqual(["bad-record", "bad-record", "bad-record"]);
    });

    it("refuses a second directory between the directory and the end record", () => {
      const first = Buffer.from(writeZip([files[0]!]));
      const end = first.length - 22;
      const directory = first.subarray(first.readUInt32LE(end + 16), end);
      expect(kinds(Buffer.concat([first.subarray(0, end), directory, first.subarray(end)]))).toEqual(["bad-record", "bad-record", "bad-record"]);
    });
  });

  it("gives a typed error for each refused archive", () => {
    const one = (file: Partial<TestFile>): string => errorKind(readZipEntries(writeZip([{ name: "a", bytes: text("hello"), ...file }])));
    expect(one({ flags: 0x0801 })).toBe("encrypted");
    expect(one({ method: 12 })).toBe("method");
    expect(one({ crc: 1 })).toBe("crc");
    expect(one({ declaredSize: 3 })).toBe("size");
    expect(one({ declaredSize: 9 })).toBe("size");
    expect(one({ method: 0, declaredSize: 9 })).toBe("size");
    expect(errorKind(readZipEntries(text("not an archive at all, and longer than 22 bytes")))).toBe("not-zip");
  });

  it("stops a zip bomb at the size of its central record, and at each limit", () => {
    const big = new Uint8Array(10_000_000);
    const bomb = writeZip([{ name: "bomb", bytes: big, declaredSize: 1000, crc: crc32(big.subarray(0, 1000)) }]);
    expect(bomb.length).toBeLessThan(20_000);
    expect(errorKind(readZipEntries(bomb))).toBe("size");
    const two = writeZip([{ name: "a", bytes: new Uint8Array(600) }, { name: "b", bytes: new Uint8Array(600) }]);
    expect(errorKind(readZipEntries(two, { entryBytes: 500 }))).toBe("limit");
    expect(errorKind(readZipEntries(two, { totalBytes: 1000 }))).toBe("limit");
    expect(errorKind(readZipEntries(two, { entries: 1 }))).toBe("limit");
    expect(readZipEntries(two, { entryBytes: 600, totalBytes: 1200, entries: 2 }).ok).toBe(true);
  });

  it("refuses a field of ZIP64 with no ZIP64 record, and archives on more than one disk", () => {
    const archive = writeZip([{ name: "a", bytes: text("x") }]);
    const end = archive.length - 22;
    const view = (bytes: Uint8Array) => new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const zip64 = archive.slice();
    view(zip64).setUint32(end + 16, 0xffffffff, true);
    expect(errorKind(readZipEntries(zip64))).toBe("zip64");
    const locator = new Uint8Array(20);
    view(locator).setUint32(0, 0x07064b50, true);
    expect(errorKind(readZipEntries(concat([archive.subarray(0, end), locator, archive.subarray(end)])))).toBe("zip64");
    const disks = archive.slice();
    view(disks).setUint16(end + 4, 1, true);
    expect(errorKind(readZipEntries(disks))).toBe("multi-disk");
  });
});

describe("writeZipEntries", () => {
  const entry = fc.record({
    name: fc.string({ minLength: 1, maxLength: 40 }).filter((name) => !name.endsWith("/") && !name.includes("\\")),
    bytes: fc.uint8Array({ maxLength: 2000 }),
    method: fc.constantFrom<0 | 8>(0, 8),
    modified: fc.option(fc.integer({ min: 0, max: 0x7fffffff }).map((seconds) => new Date(seconds * 1000)), { nil: null }),
  });

  it("writes an archive that readZipEntries reads back: each name, its bytes and its time to the second", () => {
    fc.assert(
      fc.property(fc.uniqueArray(entry, { maxLength: 8, selector: (each) => each.name }), (entries) => {
        const result = readZipEntries(writeZipEntries(entries));
        expect(result.ok).toBe(true);
        if (!result.ok) return;
        expect(result.entries.map((each) => each.name)).toEqual(entries.map((each) => each.name));
        result.entries.forEach((each, index) => {
          expect(each.bytes).toEqual(entries[index]!.bytes);
          expect(each.modified?.getTime() ?? null).toBe(entries[index]!.modified?.getTime() ?? null);
        });
      }),
      { seed: seedOf("writes an archive that readZipEntries reads back") },
    );
  });

  it("gives the same bytes for the same entries, and deflates a text that repeats", () => {
    const text = utf8.encode("one line of text\n".repeat(1000));
    const entries: ZipWriteEntry[] = [{ name: "a/b.txt", bytes: text, modified: new Date(Date.UTC(2026, 10, 23, 20, 0, 0)) }];
    expect(writeZipEntries(entries)).toEqual(writeZipEntries(entries));
    expect(writeZipEntries(entries).length).toBeLessThan(text.length / 10);
    expect(writeZipEntries([{ ...entries[0]!, method: 0 }]).length).toBeGreaterThan(text.length);
  });

  it("writes the DOS time of a time in its years, and the reader takes the extended time first", () => {
    const at = new Date(Date.UTC(2026, 10, 23, 20, 15, 31));
    const bytes = writeZipEntries([{ name: "x", bytes: new Uint8Array([1]), modified: at, method: 0 }]);
    const view = new DataView(bytes.buffer, bytes.byteOffset);
    expect(view.getUint16(12, true)).toBe(((2026 - 1980) << 9) | (11 << 5) | 23);
    expect(view.getUint16(10, true)).toBe((20 << 11) | (15 << 5) | 15);
    const result = readZipEntries(bytes);
    expect(result.ok && result.entries[0]!.modified?.getTime()).toBe(at.getTime());
  });

  it("refuses a time out of the extended field and an unknown method", () => {
    const one = { name: "x", bytes: new Uint8Array(0) };
    expect(() => writeZipEntries([{ ...one, modified: new Date(-1000) }])).toThrow(RangeError);
    expect(() => writeZipEntries([{ ...one, method: 12 as 0 }])).toThrow(RangeError);
  });
});

/** The result of a loop over the chunks of a stream: the bytes and the count of chunks, or the error of the stream. */
type Collected = { readonly bytes: Uint8Array; readonly chunks: number; readonly largest: number } | { readonly error: string; readonly seen: number };

async function collect(chunks: AsyncIterable<Uint8Array>): Promise<Collected> {
  const parts: Uint8Array[] = [];
  let seen = 0;
  try {
    for await (const chunk of chunks) {
      parts.push(chunk);
      seen += chunk.byteLength;
    }
  } catch (error) {
    if (error instanceof ArchiveStreamError) return { error: error.error.kind, seen };
    throw error;
  }
  return { bytes: concat(parts), chunks: parts.length, largest: Math.max(0, ...parts.map((part) => part.byteLength)) };
}

/** This function streams the entry `name` and gives the collected result, or the kind of the error of the start. */
async function streamed(archive: Uint8Array, name: string, limits?: ZipStreamLimits): Promise<Collected | string> {
  const result = streamZipEntry(archive, name, limits);
  return result.ok ? collect(result.chunks) : result.error.kind;
}

function bytesOf(value: Collected | string): Uint8Array | string {
  if (typeof value === "string") return value;
  return "bytes" in value ? value.bytes : value.error;
}

function streamErrorOf(value: Collected | string): string | undefined {
  return typeof value === "object" && "error" in value ? value.error : undefined;
}

describe("writeZipEntries, with kinds and modes", () => {
  it("writes the kind and the mode of each entry, and readZipEntries reads them back", () => {
    const bytes = writeZipEntries([
      { name: "run.sh", bytes: text("x"), mode: 0o755 },
      { name: "link", bytes: text("run.sh"), kind: "symlink" },
      { name: "dir/", bytes: text(""), mode: 0o700 },
      { name: "plain", bytes: text("x") },
    ]);
    const result = readZipEntries(bytes, { folders: true });
    expect(result.ok && result.entries.map((entry) => [entry.name, entry.kind, entry.mode, entry.linkTarget])).toEqual([
      ["run.sh", "file", 0o755, null],
      ["link", "symlink", 0o777, "run.sh"],
      ["dir/", "directory", 0o700, null],
      ["plain", "file", null, null],
    ]);
  });

  it("writes an entry with no kind and no mode as before: no attributes, also for a name with a slash and bytes", () => {
    const bytes = Buffer.from(writeZipEntries([{ name: "a/", bytes: text("x") }]));
    const central = bytes.indexOf("PK\u0001\u0002");
    expect([bytes.readUInt16LE(central + 4), bytes.readUInt32LE(central + 38)]).toEqual([20, 0]);
    expect(names(bytes)).toEqual(["a/"]);
  });

  it("reads an entry with bytes as a file, also with a slash at the end of its name", () => {
    for (const mode of [undefined, 0o644]) {
      const read = readZipEntries(writeZipEntries([{ name: "a/", bytes: text("x"), ...(mode === undefined ? {} : { mode }) }]));
      expect(read).toMatchObject({ ok: true, entries: [{ name: "a/", kind: "file", mode: mode ?? null, bytes: text("x") }] });
    }
    // With no bytes, the slash makes it a folder, and the reader leaves it out by default
    expect(readZipEntries(writeZipEntries([{ name: "a/", bytes: text("") }]))).toMatchObject({ ok: true, entries: [] });
  });

  it("refuses a kind and a mode that it cannot write", () => {
    expect(() => writeZipEntries([{ name: "a", bytes: text(""), kind: "other" }])).toThrow(RangeError);
    expect(() => writeZipEntries([{ name: "a", bytes: text(""), kind: "directory" }])).toThrow(RangeError);
    expect(() => writeZipEntries([{ name: "a/", bytes: text("x"), kind: "directory" }])).toThrow(RangeError);
    for (const mode of [-1, 0.5, 0o10000]) expect(() => writeZipEntries([{ name: "a", bytes: text(""), mode }])).toThrow(RangeError);
  });
});

describe("listZipEntries", () => {
  it("gives the records of the files, without their bytes, in the order of readZipEntries", () => {
    const at = new Date(Date.UTC(2026, 10, 23, 20, 15, 30));
    const archive = writeZipEntries([
      { name: "dir/", bytes: new Uint8Array(0), method: 0 },
      { name: "dir/a.txt", bytes: text("hello"), method: 0, modified: at },
      { name: "b.txt", bytes: text("one line\n".repeat(100)) },
    ]);
    const result = listZipEntries(archive);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.entries.map((entry) => [entry.name, entry.method, entry.size, entry.crc])).toEqual([
      ["dir/a.txt", 0, 5, crc32(text("hello"))],
      ["b.txt", 8, 900, crc32(text("one line\n".repeat(100)))],
    ]);
    expect(result.entries[0]!.compressedSize).toBe(5);
    expect(result.entries[1]!.compressedSize).toBeLessThan(900);
    expect(result.entries[0]!.modified?.getTime()).toBe(at.getTime());
    expect(result.entries[0]!.offset).toBeGreaterThan(0);
    const read = readZipEntries(archive);
    expect(read.ok && read.entries.map((entry) => entry.name)).toEqual(result.entries.map((entry) => entry.name));
  });

  it("refuses the same archives as readZipEntries, and applies the limit of entries", () => {
    const one = (file: Partial<TestFile>): string => {
      const result = listZipEntries(writeZip([{ name: "a", bytes: text("hello"), ...file }]));
      return result.ok ? "ok" : result.error.kind;
    };
    expect(one({ flags: 0x0801 })).toBe("encrypted");
    expect(one({ method: 12 })).toBe("method");
    expect(one({ crc: 1 })).toBe("ok");
    const notZip = listZipEntries(text("not an archive at all, and longer than 22 bytes"));
    expect(notZip.ok ? "ok" : notZip.error.kind).toBe("not-zip");
    const two = writeZip([{ name: "a", bytes: text("1") }, { name: "b", bytes: text("2") }]);
    const limited = listZipEntries(two, { entries: 1 });
    expect(limited.ok ? "ok" : limited.error.kind).toBe("limit");
  });
});

describe("streamZipEntry", () => {
  const entries = fc.uniqueArray(
    fc.record({
      name: fc.stringMatching(/^[a-z0-9_.-]{1,12}$/),
      bytes: fc.oneof(fc.uint8Array({ maxLength: 3000 }), fc.string({ maxLength: 800 }).map(text)),
      method: fc.constantFrom<0 | 8>(0, 8),
    }),
    { selector: (entry) => entry.name, minLength: 1, maxLength: 6 },
  );

  it("gives the bytes of each entry of writeZipEntries, the same bytes as readZipEntries", async () => {
    await fc.assert(
      fc.asyncProperty(entries, async (input) => {
        const archive = writeZipEntries(input);
        const read = readZipEntries(archive);
        expect(read.ok).toBe(true);
        if (!read.ok) return;
        for (const [index, entry] of input.entries()) {
          const bytes = bytesOf(await streamed(archive, entry.name));
          expect(bytes).toEqual(entry.bytes);
          expect(bytes).toEqual(read.entries[index]!.bytes);
        }
      }),
      { numRuns: 50, seed: seedOf("gives the bytes of each entry of writeZipEntries") },
    );
  });

  it("gives the record of the entry with the stream", () => {
    const archive = writeZipEntries([{ name: "a.txt", bytes: text("abc"), method: 0 }]);
    const result = streamZipEntry(archive, "a.txt");
    expect(result.ok && [result.entry.name, result.entry.method, result.entry.size]).toEqual(["a.txt", 0, 3]);
  });

  it("streams a large entry in many chunks, for the two methods", async () => {
    const lines = Array.from({ length: 60_000 }, (_, index) => `${index},trip_${index % 97},08:${String(index % 60).padStart(2, "0")}:00\n`).join("");
    const bytes = text(lines);
    for (const method of [0, 8] as const) {
      const archive = writeZipEntries([{ name: "stop_times.txt", bytes, method }]);
      const result = await streamed(archive, "stop_times.txt");
      if (typeof result !== "object" || !("bytes" in result)) throw new Error(`The stream failed: ${JSON.stringify(result)}`);
      expect(result.chunks).toBeGreaterThan(10);
      expect(result.largest).toBeLessThanOrEqual(64 * 1024);
      expect(result.bytes).toEqual(bytes);
    }
  });

  it("gives the event loop a turn after each chunk of a stored entry", async () => {
    const bytes = text("y".repeat(4 * 64 * 1024));
    const archive = writeZipEntries([{ name: "stored", bytes, method: 0 }]);
    const result = streamZipEntry(archive, "stored");
    if (!result.ok) throw new Error(result.error.message);
    // A chain of immediates counts the turns of the event loop. A chain of microtasks gives it no turn.
    let ticks = 0;
    let timer = setImmediate(function tick() {
      ticks += 1;
      timer = setImmediate(tick);
    });
    const seen: number[] = [];
    try {
      for await (const chunk of result.chunks) {
        seen.push(ticks);
        expect(chunk.byteLength).toBe(64 * 1024);
      }
    } finally {
      clearImmediate(timer);
    }
    expect(seen).toHaveLength(4);
    expect(seen.at(-1)).toBeGreaterThan(seen[0]!);
  });

  it("stops at a break, and a new loop over the chunks starts a new stream", async () => {
    const bytes = text("x".repeat(500_000));
    const archive = writeZipEntries([{ name: "big", bytes }]);
    const result = streamZipEntry(archive, "big");
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    let first = 0;
    for await (const chunk of result.chunks) {
      first = chunk.byteLength;
      break;
    }
    expect(first).toBeGreaterThan(0);
    expect(bytesOf(await collect(result.chunks))).toEqual(bytes);
    const iterator = result.chunks[Symbol.asyncIterator]();
    await iterator.next();
    expect(await iterator.return?.()).toEqual({ done: true, value: undefined });
    expect(await iterator.next()).toEqual({ done: true, value: undefined });
  });

  it("gives the kind missing for a name that is not a file of the archive", async () => {
    const archive = writeZipEntries([{ name: "dir/", bytes: new Uint8Array(0), method: 0 }, { name: "dir/a", bytes: text("x") }]);
    expect(await streamed(archive, "b")).toBe("missing");
    expect(await streamed(archive, "dir/")).toBe("missing");
    const result = streamZipEntry(archive, "b");
    expect(!result.ok && result.error.entry).toBe("b");
  });

  it("throws an ArchiveStreamError at the end of an entry with a wrong CRC-32", async () => {
    for (const method of [0, 8]) {
      const result = await streamed(writeZip([{ name: "a", bytes: text("hello"), method, crc: 1 }]), "a");
      expect(typeof result === "object" && "error" in result && [result.error, result.seen]).toEqual(["crc", 5]);
    }
  });

  it("gives the kind size for an entry of a wrong size, and stops a zip bomb at its size", async () => {
    const short = await streamed(writeZip([{ name: "a", bytes: text("hello"), declaredSize: 9, crc: crc32(text("hello")) }]), "a");
    expect(streamErrorOf(short)).toBe("size");
    expect(await streamed(writeZip([{ name: "a", bytes: text("hello"), method: 0, declaredSize: 9 }]), "a")).toBe("size");
    const big = new Uint8Array(10_000_000);
    const bomb = await streamed(writeZip([{ name: "bomb", bytes: big, declaredSize: 1000, crc: crc32(big.subarray(0, 1000)) }]), "bomb");
    expect(streamErrorOf(bomb)).toBe("size");
    expect(typeof bomb === "object" && "seen" in bomb && bomb.seen).toBeLessThanOrEqual(1000);
  });

  it("gives the kind inflate for deflated data that is not valid", async () => {
    const archive = writeZip([{ name: "a", bytes: text("hello hello hello") }]);
    // The first byte of the data gets the block type 3, which deflate does not have.
    archive[30 + 1] = 0x07;
    expect(streamErrorOf(await streamed(archive, "a"))).toBe("inflate");
  });

  it("applies its limits, and the default limit of the entry is larger than the limit of readZipEntries", async () => {
    const two = writeZip([{ name: "a", bytes: new Uint8Array(600) }, { name: "b", bytes: new Uint8Array(600) }]);
    expect(await streamed(two, "a", { entryBytes: 500 })).toBe("limit");
    expect(await streamed(two, "a", { entries: 1 })).toBe("limit");
    expect(bytesOf(await streamed(two, "b", { entryBytes: 600, entries: 2 }))).toEqual(new Uint8Array(600));
    expect(DEFAULT_ZIP_STREAM_LIMITS.entryBytes).toBeGreaterThan(DEFAULT_ARCHIVE_LIMITS.entryBytes);
  });

  it("never throws at the start, and gives a known kind of error, for each prefix and each changed byte", async () => {
    const kinds: readonly string[] = [...ARCHIVE_ERROR_KINDS, "missing"];
    await fc.assert(
      fc.asyncProperty(entries, fc.nat(), fc.nat(), fc.integer({ min: 1, max: 255 }), async (input, cut, at, xor) => {
        const archive = writeZipEntries(input);
        const name = input[0]!.name;
        const changed = archive.slice();
        changed[at % changed.length]! ^= xor;
        for (const bytes of [archive.subarray(0, cut % archive.length), changed]) {
          const result = await streamed(bytes, name);
          if (typeof result === "string") expect(kinds).toContain(result);
          else if ("error" in result) expect(ARCHIVE_ERROR_KINDS).toContain(result.error);
        }
      }),
      { numRuns: 100, seed: seedOf("never throws at the start") },
    );
  });
});
