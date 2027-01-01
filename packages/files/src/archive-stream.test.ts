/** An archive that is not in memory: the reads of a source and of a file handle, and the writer that gives chunks. */

import { seedOf } from "@mark1russell7/rigor-generators";
import { createReadStream, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { open, type FileHandle } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { runInNewContext } from "node:vm";
import { spawnSync } from "node:child_process";
import { inflateRawSync } from "node:zlib";
import { randomBytes } from "node:crypto";

import fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  ArchiveStreamError,
  listZipEntries,
  listZipEntriesFrom,
  readZipEntries,
  streamZipEntryFrom,
  writeZipChunks,
  writeZipEntries,
  zipFileSource,
  type ZipChunksEntry,
  type ZipSource,
  type ZipStreamResult,
} from "./archive.ts";
import { writeFileAtomic } from "./atomic.ts";
import { deflateParts } from "./zip-write.ts";

const utf8 = (value: string): Uint8Array => new TextEncoder().encode(value);
const text = (bytes: Uint8Array): string => new TextDecoder().decode(bytes);

async function all(chunks: AsyncIterable<Uint8Array>): Promise<Uint8Array> {
  const parts: Uint8Array[] = [];
  for await (const chunk of chunks) parts.push(chunk);
  return new Uint8Array(Buffer.concat(parts));
}

/** This generator gives the bytes in chunks of `size` bytes. */
async function* chunksOf(bytes: Uint8Array, size: number): AsyncGenerator<Uint8Array> {
  for (let at = 0; at < bytes.length; at += size) yield bytes.subarray(at, at + size);
}

/** This function gives a source of bytes that records each range that the reader asks for. */
function recorded(bytes: Uint8Array, read = (offset: number, length: number): Uint8Array => bytes.subarray(offset, offset + length)): ZipSource & { readonly ranges: [number, number][] } {
  const ranges: [number, number][] = [];
  return {
    ranges,
    size: bytes.length,
    read: async (offset, length) => {
      ranges.push([offset, length]);
      return read(offset, length);
    },
  };
}

/** This function gives the chunks of a stream that started, and throws the error of each other one. */
function chunksFrom(result: ZipStreamResult): AsyncIterable<Uint8Array> {
  if (!result.ok) throw new Error(result.error.message);
  return result.chunks;
}

let folder: string;
const handles: FileHandle[] = [];

beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), "files-archive-"));
});
afterEach(async () => {
  for (const handle of handles.splice(0)) await handle.close();
  rmSync(folder, { recursive: true, force: true });
});

async function handleOf(name: string): Promise<FileHandle> {
  const handle = await open(join(folder, name));
  handles.push(handle);
  return handle;
}

describe("a file handle", () => {
  const large = randomBytes(300_000);
  const entries = [
    { name: "stored.bin", bytes: large, method: 0 as const, mode: 0o640 },
    { name: "deflated.txt", bytes: utf8("a line of text\n".repeat(40_000)), modified: new Date(1_790_000_000_000) },
    { name: "link", bytes: utf8("stored.bin"), kind: "symlink" as const },
    { name: "empty", bytes: new Uint8Array(0) },
  ];

  it("gives the records and the bytes of each entry, also of two streams at one time", async () => {
    const archive = writeZipEntries(entries);
    writeFileSync(join(folder, "a.zip"), archive);
    const source = await zipFileSource(await handleOf("a.zip"));
    expect(source.size).toBe(archive.length);
    const list = await listZipEntriesFrom(source);
    expect(list).toEqual(listZipEntries(archive));
    if (!list.ok) return;
    const contents = await Promise.all(list.entries.map(async (entry) => all(chunksFrom(await streamZipEntryFrom(source, entry)))));
    contents.forEach((content, index) => expect(Buffer.compare(content, entries[index]!.bytes), entries[index]!.name).toBe(0));
  });

  it("gives a typed error for a file that is not an archive, and for a file that became shorter", async () => {
    writeFileSync(join(folder, "a.zip"), "no archive");
    expect(await listZipEntriesFrom(await zipFileSource(await handleOf("a.zip")))).toMatchObject({ ok: false, error: { kind: "not-zip" } });
    writeFileSync(join(folder, "b.zip"), writeZipEntries(entries));
    const source = await zipFileSource(await handleOf("b.zip"));
    const list = await listZipEntriesFrom(source);
    if (!list.ok) throw new Error(list.error.message);
    const stream = await streamZipEntryFrom(source, list.entries[0]!);
    writeFileSync(join(folder, "b.zip"), "short");
    await expect(all(chunksFrom(stream))).rejects.toMatchObject({ name: "ArchiveStreamError", error: { kind: "truncated", entry: "stored.bin" } });
    expect(await listZipEntriesFrom(source)).toMatchObject({ ok: false, error: { kind: "truncated" } });
    expect(await streamZipEntryFrom(source, list.entries[0]!)).toMatchObject({ ok: false, error: { kind: "truncated" } });
  });
});

describe("a source", () => {
  const body = randomBytes(1_000_000);
  const archive = writeZipEntries([{ name: "body", bytes: body, method: 0 }, { name: "text", bytes: utf8("the text") }]);

  it("reads only the end for a list, and only the entry for a stream", async () => {
    const source = recorded(archive);
    const list = await listZipEntriesFrom(source);
    if (!list.ok) throw new Error(list.error.message);
    expect(source.ranges.reduce((sum, [, length]) => sum + length, 0)).toBeLessThan(70_000);
    source.ranges.length = 0;
    expect(text(await all(chunksFrom(await streamZipEntryFrom(source, list.entries[1]!))))).toBe("the text");
    expect(source.ranges.every(([offset]) => offset >= list.entries[1]!.offset)).toBe(true);
    source.ranges.length = 0;
    await all(chunksFrom(await streamZipEntryFrom(source, list.entries[0]!)));
    expect(Math.max(...source.ranges.map(([, length]) => length))).toBeLessThanOrEqual(64 * 1024);
  });

  it("needs few reads, also for an archive with many entries", async () => {
    const many = writeZipEntries(Array.from({ length: 5000 }, (_, index) => ({ name: `f${index}`, bytes: utf8("x") })));
    const source = recorded(many);
    const list = await listZipEntriesFrom(source);
    expect(list.ok && list.entries.length).toBe(5000);
    expect(source.ranges.length).toBeLessThanOrEqual(3);
    const one = recorded(archive);
    const entries = await listZipEntriesFrom(one);
    if (!entries.ok) throw new Error(entries.error.message);
    one.ranges.length = 0;
    await all(chunksFrom(await streamZipEntryFrom(one, entries.entries[0]!)));
    // One read for the local header, and one for each 64 KiB of the data
    expect(one.ranges.length).toBeLessThanOrEqual(1 + Math.ceil(body.length / (64 * 1024)));
  });

  it("asks for no range of 0 bytes, which HTTP cannot name", async () => {
    const empty = recorded(writeZipEntries([]));
    expect(await listZipEntriesFrom(empty)).toEqual({ ok: true, entries: [] });
    const source = recorded(writeZipEntries([{ name: "a", bytes: new Uint8Array(0), method: 0 }]));
    const list = await listZipEntriesFrom(source);
    if (!list.ok) throw new Error(list.error.message);
    expect(await all(chunksFrom(await streamZipEntryFrom(source, list.entries[0]!)))).toHaveLength(0);
    expect([...empty.ranges, ...source.ranges].filter(([, length]) => length === 0)).toEqual([]);
  });

  it("has a limit for the central directory of a source, which grows with the limit of entries, and none in memory", async () => {
    const size = 257 * 1024 * 1024;
    // The pages with zeros take no memory. The end record names a directory of 257 MiB
    const bytes = new Uint8Array(size + 22);
    const view = new DataView(bytes.buffer, size);
    view.setUint32(0, 0x06054b50, true);
    view.setUint16(8, 1, true);
    view.setUint16(10, 1, true);
    view.setUint32(12, size, true);
    expect(listZipEntries(bytes)).toMatchObject({ ok: false, error: { kind: "bad-record" } });
    expect(await listZipEntriesFrom(recorded(bytes))).toMatchObject({ ok: false, error: { kind: "limit" } });
    expect(await listZipEntriesFrom(recorded(bytes), { entries: 100_000 })).toMatchObject({ ok: false, error: { kind: "bad-record" } });
  });

  it("stops its reads after a break, and starts again in a second loop", async () => {
    const source = recorded(archive);
    const list = await listZipEntriesFrom(source);
    if (!list.ok) throw new Error(list.error.message);
    const chunks = chunksFrom(await streamZipEntryFrom(source, list.entries[0]!));
    source.ranges.length = 0;
    for await (const chunk of chunks) {
      expect(chunk.length).toBeGreaterThan(0);
      break;
    }
    expect(source.ranges).toHaveLength(1);
    expect(Buffer.compare(await all(chunks), body)).toBe(0);
  });

  it.each(["body", "text"])("gives its own error to the caller with no change: %s", async (name) => {
    const broken = Object.assign(new Error("EIO: fault"), { code: "EIO" });
    let fails = false;
    const source = recorded(archive, (offset, length) => {
      if (fails) throw broken;
      return archive.subarray(offset, offset + length);
    });
    const list = await listZipEntriesFrom(source);
    if (!list.ok) throw new Error(list.error.message);
    const entry = list.entries.find((one) => one.name === name)!;
    const chunks = chunksFrom(await streamZipEntryFrom(source, entry));
    fails = true;
    await expect(all(chunks)).rejects.toBe(broken);
    await expect(listZipEntriesFrom(source)).rejects.toBe(broken);
    await expect(streamZipEntryFrom(source, entry)).rejects.toBe(broken);
  });

  it("gives the faults of the data as ArchiveStreamError", async () => {
    const list = listZipEntries(archive);
    if (!list.ok) throw new Error(list.error.message);
    const [stored, deflated] = list.entries as [(typeof list.entries)[0], (typeof list.entries)[0]];
    const kindOf = async (source: ZipSource, entry: typeof stored): Promise<string> =>
      all(chunksFrom(await streamZipEntryFrom(source, entry))).then(
        () => "ok",
        (error: unknown) => (error instanceof ArchiveStreamError ? error.error.kind : String(error)),
      );
    const bad = archive.slice();
    bad[stored.offset + 30 + stored.name.length + 100]! ^= 1;
    bad.fill(0xff, deflated.offset + 30 + deflated.name.length, deflated.offset + 30 + deflated.name.length + deflated.compressedSize);
    expect(await kindOf(recorded(bad), stored)).toBe("crc");
    expect(await kindOf(recorded(bad), deflated)).toBe("inflate");
    expect(await kindOf(recorded(archive), { ...deflated, size: 3 })).toBe("size");
    expect(await kindOf(recorded(archive), { ...deflated, size: 30 })).toBe("size");
  });
});

/** This script prints the name, the size and the first bytes of each entry after the checks of the `zipfile` module of Python. */
const PYTHON = "import sys, zipfile\nz = zipfile.ZipFile(sys.argv[1])\nassert z.testzip() is None\nfor i in z.infolist(): print(i.filename, i.file_size, z.read(i)[:5].decode())";
const hasPython = spawnSync("python3", ["-I", "-c", "import zipfile"]).status === 0;
const hasUnzip = spawnSync("unzip", ["-v"]).status === 0;

describe("the archives of the writers in other programs", () => {
  const entries = (): ZipChunksEntry[] => [
    { name: "stream.txt", bytes: chunksOf(utf8("hello ".repeat(5000)), 999), modified: new Date(1_790_000_000_000), mode: 0o644 },
    { name: "stored.bin", bytes: chunksOf(utf8("plain data"), 3), method: 0 },
    { name: "array.txt", bytes: utf8("array") },
  ];
  const expected = ["stream.txt 30000 hello", "stored.bin 10 plain", "array.txt 5 array"];

  it.skipIf(!hasPython).each<"auto" | "always">(["auto", "always"])("Python reads each entry: zip64 %s", async (zip64) => {
    await writeFileAtomic(join(folder, "a.zip"), writeZipChunks(entries(), { zip64 }));
    const run = spawnSync("python3", ["-I", "-c", PYTHON, join(folder, "a.zip")], { encoding: "utf8" });
    expect([run.status, run.stderr, run.stdout.trim().split(/\r?\n/)]).toEqual([0, "", expected]);
  });

  it.skipIf(!hasUnzip).each<"auto" | "always">(["auto", "always"])("Info-ZIP finds no error: zip64 %s", async (zip64) => {
    await writeFileAtomic(join(folder, "a.zip"), writeZipChunks(entries(), { zip64 }));
    const run = spawnSync("unzip", ["-t", join(folder, "a.zip")], { encoding: "utf8" });
    expect([run.status, run.stdout]).toEqual([0, expect.stringContaining("No errors detected")]);
  });
});

describe("deflateParts", () => {
  it("gives one deflate stream for each size of the parts, as zlib takes at most 4 GiB in one call", () => {
    fc.assert(
      fc.property(fc.uint8Array({ maxLength: 300 }), fc.integer({ min: 1, max: 400 }), (bytes, partSize) => {
        const parts = deflateParts(bytes, partSize);
        expect(parts).toHaveLength(Math.max(1, Math.ceil(bytes.length / partSize)));
        expect(new Uint8Array(inflateRawSync(Buffer.concat(parts)))).toEqual(bytes);
      }),
      { seed: seedOf("gives one deflate stream for each size of the parts") },
    );
  });
});

describe("writeZipChunks", () => {
  const entry = fc.record({
    name: fc.string({ minLength: 1, maxLength: 12 }).filter((name) => !name.endsWith("/") && !name.includes("\\")),
    bytes: fc.uint8Array({ maxLength: 400 }),
    method: fc.constantFrom<0 | 8>(0, 8),
    mode: fc.option(fc.integer({ min: 0, max: 0o7777 }), { nil: null }),
    modified: fc.option(fc.integer({ min: 0, max: 0x7fffffff }).map((seconds) => new Date(seconds * 1000)), { nil: null }),
    /** The size of each chunk, or 0 for the bytes as one array. */
    chunk: fc.integer({ min: 0, max: 100 }),
  });

  it("gives an archive that reads back as the archive of writeZipEntries, for bytes and for streams", async () => {
    await fc.assert(
      fc.asyncProperty(fc.uniqueArray(entry, { maxLength: 5, selector: (each) => each.name }), fc.constantFrom<"auto" | "always">("auto", "always"), async (entries, zip64) => {
        const streamed = entries.map(({ chunk, ...one }): ZipChunksEntry => ({ ...one, bytes: chunk === 0 ? one.bytes : chunksOf(one.bytes, chunk) }));
        const archive = await all(writeZipChunks(streamed, { zip64 }));
        expect(readZipEntries(archive)).toEqual(readZipEntries(writeZipEntries(entries)));
      }),
      { seed: seedOf("gives an archive that reads back as the archive of writeZipEntries") },
    );
  });

  it("gives the same bytes as writeZipEntries when no entry has a stream", async () => {
    const entries = [{ name: "a", bytes: utf8("one"), modified: new Date(0) }, { name: "b/", bytes: new Uint8Array(0), mode: 0o755 }];
    expect(await all(writeZipChunks(entries))).toEqual(writeZipEntries(entries));
    expect(await all(writeZipChunks([]))).toEqual(writeZipEntries([]));
  });

  it.each([0, 8] as const)("gives no empty chunk, also when a stream gives one: method %i", async (method) => {
    const parts = async function* (): AsyncGenerator<Uint8Array> {
      yield* [utf8(""), utf8("a"), utf8(""), utf8("b"), utf8("")];
    };
    const sizes: number[] = [];
    for await (const chunk of writeZipChunks([{ name: "s", bytes: parts(), method }, { name: "w", bytes: utf8(""), method }])) sizes.push(chunk.length);
    expect(sizes.length).toBeGreaterThan(4);
    expect(sizes).not.toContain(0);
  });

  it("stops the streams of an array when writeFileAtomic fails before the write", async () => {
    writeFileSync(join(folder, "in.bin"), randomBytes(1000));
    const opened = (): ReturnType<typeof createReadStream> => createReadStream(join(folder, "in.bin"));
    const streams = [opened(), opened(), opened()] as const;
    const target = join(folder, "no-folder", "out");
    await expect(writeFileAtomic(target, writeZipChunks([{ name: "a", bytes: streams[0] }, { name: "b", bytes: streams[1] }]))).rejects.toMatchObject({ code: "ENOENT", path: expect.stringContaining("no-folder") });
    await expect(writeFileAtomic(target, streams[2])).rejects.toMatchObject({ code: "ENOENT" });
    expect(streams.map((stream) => stream.destroyed)).toEqual([true, true, true]);
  });

  it("stops the streams of an array when a readable of the chunks gets an error before its first read", async () => {
    writeFileSync(join(folder, "in.bin"), randomBytes(1000));
    const streams = [createReadStream(join(folder, "in.bin")), createReadStream(join(folder, "in.bin"))] as const;
    const readable = Readable.from(writeZipChunks([{ name: "a", bytes: streams[0] }, { name: "b", bytes: streams[1] }]));
    const stop = new Error("the request ended");
    const failed = new Promise((resolve) => readable.once("error", resolve));
    readable.destroy(stop);
    expect(await failed).toBe(stop);
    expect(streams.map((stream) => stream.destroyed)).toEqual([true, true]);
  });

  it.each<[0 | 8, "destroy" | "break"]>([[0, "destroy"], [8, "destroy"], [8, "break"]])("stops a stream that gives no more data during its read: method %i, %s", async (method, way) => {
    let gave = false;
    const stalled = new Readable({
      read() {
        if (!gave) this.push(randomBytes(200_000));
        gave = true;
      },
    });
    const chunks = writeZipChunks([{ name: "a", bytes: stalled, method }]);
    if (way === "break") {
      // The deflater gives some chunks, while its input waits for data
      for await (const chunk of chunks) if (chunk.length > 1000) break;
    } else {
      const reply = Readable.from(chunks);
      const closed = new Promise((resolve) => reply.once("close", resolve));
      // The flow takes each chunk, so the writer then waits for the next one
      reply.resume();
      await expect.poll(() => gave && stalled.readableLength === 0).toBe(true);
      await new Promise((resolve) => setTimeout(resolve, 20));
      reply.destroy();
      await closed;
    }
    expect(stalled.destroyed).toBe(true);
  });

  it("takes an array of another realm as bytes, not as a stream", async () => {
    const foreign = runInNewContext("[new Uint8Array([104, 105]), new Uint8Array(0)]") as [Uint8Array, Uint8Array];
    expect(foreign[0] instanceof Uint8Array).toBe(false);
    const entriesOf = (one: Uint8Array, two: Uint8Array): ZipChunksEntry[] => [{ name: "a", bytes: one, method: 0 }, { name: "d/", bytes: two, kind: "directory" }];
    const own = writeZipEntries(entriesOf(utf8("hi"), new Uint8Array(0)) as Parameters<typeof writeZipEntries>[0]);
    expect(writeZipEntries(entriesOf(...foreign) as Parameters<typeof writeZipEntries>[0])).toEqual(own);
    expect(await all(writeZipChunks(entriesOf(...foreign)))).toEqual(own);
    expect(readZipEntries(await all(writeZipChunks([{ name: "a", bytes: (async function* () { yield foreign[0]; })() }])))).toMatchObject({ ok: true, entries: [{ name: "a", bytes: utf8("hi") }] });
  });

  it("writes the sizes and the CRC-32 of a stream after its data", async () => {
    const archive = Buffer.from(await all(writeZipChunks([{ name: "a", bytes: chunksOf(utf8("hello"), 2), method: 0 }])));
    expect(archive.readUInt16LE(6)).toBe(0x0808);
    // The ZIP64 field of the local header tells a program that reads from a pipe that the sizes of the descriptor have 64 bits
    expect([archive.readUInt16LE(4), archive.readUInt32LE(14), archive.readUInt32LE(18), archive.readUInt32LE(22)]).toEqual([45, 0, 0xffffffff, 0xffffffff]);
    expect([archive.readUInt16LE(28), archive.readUInt16LE(31), archive.readUInt16LE(33)]).toEqual([20, 1, 16]);
    expect(archive.subarray(51, 56).toString()).toBe("hello");
    expect([archive.readUInt32LE(56), archive.readUInt32LE(60), archive.readBigUInt64LE(64), archive.readBigUInt64LE(72)]).toEqual([0x08074b50, 0x3610a686, 5n, 5n]);
    expect(archive.readUInt32LE(80)).toBe(0x02014b50);
  });

  it("writes a file of files with one chunk of a stream at a time", async () => {
    const bytes = randomBytes(500_000);
    writeFileSync(join(folder, "in.bin"), bytes);
    const opened: string[] = [];
    async function* entries(): AsyncGenerator<ZipChunksEntry> {
      for (const name of ["one", "two"]) {
        opened.push(name);
        yield { name, bytes: createReadStream(join(folder, "in.bin")), method: name === "one" ? 0 : 8 };
      }
    }
    const chunks = writeZipChunks(entries());
    expect(opened).toEqual([]);
    await writeFileAtomic(join(folder, "out.zip"), chunks);
    const source = await zipFileSource(await handleOf("out.zip"));
    const list = await listZipEntriesFrom(source);
    if (!list.ok) throw new Error(list.error.message);
    expect(list.entries.map(({ name, size }) => [name, size])).toEqual([["one", 500_000], ["two", 500_000]]);
    for (const one of list.entries) expect(Buffer.compare(await all(chunksFrom(await streamZipEntryFrom(source, one))), bytes)).toBe(0);
  });

  it.each<0 | 8>([0, 8])("stops at the error of a stream, and writeFileAtomic leaves no file: method %i", async (method) => {
    const broken = new Error("the stream is broken");
    async function* breaks(): AsyncGenerator<Uint8Array> {
      yield utf8("a part");
      throw broken;
    }
    await expect(writeFileAtomic(join(folder, "out.zip"), writeZipChunks([{ name: "a", bytes: breaks(), method }]))).rejects.toBe(broken);
    expect(readdirSync(folder)).toEqual([]);
  });

  it.each<0 | 8>([0, 8])("releases the stream of the entry after a break: method %i", async (method) => {
    let released = false;
    let given = 0;
    async function* endless(): AsyncGenerator<Uint8Array> {
      try {
        for (;;) {
          given += 1;
          yield randomBytes(50_000);
        }
      } finally {
        released = true;
      }
    }
    let count = 0;
    for await (const chunk of writeZipChunks([{ name: "a", bytes: endless(), method }])) {
      expect(chunk.length).toBeGreaterThan(0);
      count += 1;
      if (count === 4) break;
    }
    await expect.poll(() => released).toBe(true);
    expect(given).toBeLessThan(50);
  });

  it("gives the open error of a read stream to the caller, and the process continues", async () => {
    const missing = (): ZipChunksEntry => ({ name: "missing", bytes: createReadStream(join(folder, "missing.bin")) });
    const large = { name: "large", bytes: chunksOf(randomBytes(2_000_000), 10_000) };
    await expect(writeFileAtomic(join(folder, "out.zip"), writeZipChunks([missing()]))).rejects.toMatchObject({ code: "ENOENT" });
    // The second stream fails while the writer reads the first one
    await expect(writeFileAtomic(join(folder, "out.zip"), writeZipChunks([large, missing()]))).rejects.toMatchObject({ code: "ENOENT" });
    const one = (async function* () {
      yield missing();
    })();
    await expect(writeFileAtomic(join(folder, "out.zip"), writeZipChunks(one))).rejects.toMatchObject({ code: "ENOENT" });
    await expect(writeFileAtomic(join(folder, "out.bin"), createReadStream(join(folder, "missing.bin")))).rejects.toMatchObject({ code: "ENOENT" });
    expect(readdirSync(folder)).toEqual([]);
  });

  it("stops each stream that had no turn: after a field that is not valid, and after a break at the first header", async () => {
    writeFileSync(join(folder, "in.bin"), randomBytes(1000));
    const streams = (): [ReturnType<typeof createReadStream>, ReturnType<typeof createReadStream>] => [createReadStream(join(folder, "in.bin")), createReadStream(join(folder, "in.bin"))];
    const refused = streams();
    await expect(all(writeZipChunks([{ name: "a", bytes: refused[0], modified: new Date(-1) }, { name: "b", bytes: refused[1] }]))).rejects.toThrow(RangeError);
    expect(refused.map((stream) => stream.destroyed)).toEqual([true, true]);
    const left = streams();
    for await (const chunk of writeZipChunks([{ name: "a", bytes: left[0] }, { name: "b", bytes: left[1] }])) {
      expect(chunk.length).toBeGreaterThan(0);
      break;
    }
    expect(left.map((stream) => stream.destroyed)).toEqual([true, true]);
    // Another iterable has no `destroy`, and its iterator has `return`. An error of one stop does not keep the next stream open
    const stops: string[] = [];
    const other = (name: string): AsyncIterable<Uint8Array> => ({
      [Symbol.asyncIterator]: () => ({
        next: async () => ({ done: true, value: undefined }),
        return: async () => {
          stops.push(name);
          throw new Error("the stop failed");
        },
      }),
    });
    await expect(all(writeZipChunks([{ name: "a", bytes: other("a"), method: 12 as 0 }, { name: "b", bytes: other("b") }]))).rejects.toThrow(RangeError);
    expect(stops).toEqual(["a", "b"]);
  });

  it("refuses a text chunk, a folder with a stream, and the fields that writeZipEntries refuses", async () => {
    // A read stream with an encoding gives texts, which the types do not show
    const texts = (async function* () {
      yield "text" as unknown as Uint8Array;
    })();
    await expect(all(writeZipChunks([{ name: "a", bytes: texts }]))).rejects.toThrow(TypeError);
    await expect(all(writeZipChunks([{ name: "a/", bytes: chunksOf(utf8("x"), 1), kind: "directory" }]))).rejects.toThrow(RangeError);
    await expect(all(writeZipChunks([{ name: "a", bytes: utf8("x"), method: 12 as 0 }]))).rejects.toThrow(RangeError);
  });
});
