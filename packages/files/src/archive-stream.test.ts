/** An archive that is not in memory: the reads of a source and of a file handle, and the writer that gives chunks. */

import { createReadStream, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { open, type FileHandle } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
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

describe("writeZipChunks", () => {
  const entry = fc.record({
    name: fc.string({ minLength: 1, maxLength: 12 }).filter((name) => !name.endsWith("/")),
    bytes: fc.uint8Array({ maxLength: 400 }),
    method: fc.constantFrom<0 | 8>(0, 8),
    mode: fc.option(fc.integer({ min: 0, max: 0o7777 }), { nil: null }),
    modified: fc.option(fc.integer({ min: 0, max: 0xffffffff }).map((seconds) => new Date(seconds * 1000)), { nil: null }),
    /** The size of each chunk, or 0 for the bytes as one array. */
    chunk: fc.integer({ min: 0, max: 100 }),
  });

  it("gives an archive that reads back as the archive of writeZipEntries, for bytes and for streams", async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(entry, { maxLength: 5 }), fc.constantFrom<"auto" | "always">("auto", "always"), async (entries, zip64) => {
        const streamed = entries.map(({ chunk, ...one }): ZipChunksEntry => ({ ...one, bytes: chunk === 0 ? one.bytes : chunksOf(one.bytes, chunk) }));
        const archive = await all(writeZipChunks(streamed, { zip64 }));
        expect(readZipEntries(archive)).toEqual(readZipEntries(writeZipEntries(entries)));
      }),
    );
  });

  it("gives the same bytes as writeZipEntries when no entry has a stream", async () => {
    const entries = [{ name: "a", bytes: utf8("one"), modified: new Date(0) }, { name: "b/", bytes: new Uint8Array(0), mode: 0o755 }];
    expect(await all(writeZipChunks(entries))).toEqual(writeZipEntries(entries));
    expect(await all(writeZipChunks([]))).toEqual(writeZipEntries([]));
  });

  it("writes the sizes and the CRC-32 of a stream after its data", async () => {
    const archive = Buffer.from(await all(writeZipChunks([{ name: "a", bytes: chunksOf(utf8("hello"), 2), method: 0 }])));
    expect(archive.readUInt16LE(6)).toBe(0x0808);
    expect([archive.readUInt32LE(14), archive.readUInt32LE(18), archive.readUInt32LE(22)]).toEqual([0, 0, 0]);
    expect(archive.subarray(31, 36).toString()).toBe("hello");
    expect([archive.readUInt32LE(36), archive.readUInt32LE(40), archive.readUInt32LE(44), archive.readUInt32LE(48)]).toEqual([0x08074b50, 0x3610a686, 5, 5]);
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
