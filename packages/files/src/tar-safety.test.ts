import { spawnSync } from "node:child_process";
import { closeSync, createReadStream, ftruncateSync, mkdtempSync, openSync, readFileSync, rmSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { gzipSync } from "node:zlib";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { listTarEntries, type TarListResult } from "./archive.ts";

/** Faults of tar archives that are rare or hostile. Each one is an archive whose list and whose extraction can differ. */

interface Header {
  readonly name?: string | Uint8Array;
  readonly type?: string;
  readonly body?: string | Uint8Array;
  readonly link?: string | Uint8Array;
  readonly magic?: string;
  /** Bytes to write in the header before the sum: an offset and a text. */
  readonly at?: ReadonlyArray<readonly [number, string]>;
  /** The sum is the sum of signed bytes, as some old programs wrote it. */
  readonly signed?: boolean;
}

const bytesOf = (value: string | Uint8Array): Uint8Array => (typeof value === "string" ? new TextEncoder().encode(value) : value);

/** This function writes an archive with its two blocks of zeros, with no check. The time of each header is the second 1,000. */
function tar(...headers: readonly Header[]): Buffer {
  const parts = headers.map((header) => {
    const body = bytesOf(header.body ?? "");
    const block = Buffer.alloc(512);
    block.set(bytesOf(header.name ?? "a.txt").subarray(0, 100), 0);
    block.write("0000644\0", 100);
    block.write(`${body.length.toString(8).padStart(11, "0")}\0`, 124);
    block.write(`${(1000).toString(8).padStart(11, "0")}\0`, 136);
    block.write(header.type ?? "0", 156);
    block.set(bytesOf(header.link ?? ""), 157);
    block.write(header.magic ?? "ustar\x0000", 257);
    for (const [at, value] of header.at ?? []) block.write(value, at);
    block.fill(0x20, 148, 156);
    const sum = block.reduce((all, byte) => all + (header.signed === true && byte > 127 ? byte - 256 : byte), 0);
    block.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148);
    return Buffer.concat([block, body, Buffer.alloc((512 - (body.length % 512)) % 512)]);
  });
  return Buffer.concat([...parts, Buffer.alloc(1024)]);
}

/** This function writes the records of a PAX header. */
function pax(...fields: ReadonlyArray<readonly [key: string, value: string | Uint8Array]>): Buffer {
  return Buffer.concat(
    fields.map(([key, value]) => {
      const rest = Buffer.concat([Buffer.from(` ${key}=`), bytesOf(value), Buffer.from("\n")]);
      let length = rest.length + 1;
      while (String(length).length + rest.length !== length) length = String(length).length + rest.length;
      return Buffer.concat([Buffer.from(String(length)), rest]);
    }),
  );
}

/** This function gives the first entry, or the kind of the error. */
async function first(bytes: Uint8Array): Promise<unknown> {
  const result = await listTarEntries([bytes]);
  return result.ok ? result.entries[0] : result.error.kind;
}

const LATIN = new Uint8Array([0x63, 0x61, 0x66, 0xe9]);

describe("a name that is not valid UTF-8", () => {
  it("is refused in each field that is the name or the target", async () => {
    expect(await first(tar({ name: LATIN }))).toBe("bad-record");
    expect(await first(tar({ type: "2", link: LATIN }))).toBe("bad-record");
    expect(await first(tar({ type: "L", body: LATIN }, {}))).toBe("bad-record");
    expect(await first(tar({ type: "K", body: LATIN }, { type: "2", link: "t" }))).toBe("bad-record");
    expect(await first(tar({ type: "x", body: pax(["path", LATIN]) }, {}))).toBe("bad-record");
  });

  it("has no effect in a header whose name comes from an extended header, because tar cuts that field at 100 bytes", async () => {
    const long = "é".repeat(70);
    // The field has 99 bytes of the name and half of a character
    const cut = bytesOf(`x${long}`).subarray(0, 100);
    expect(await first(tar({ type: "x", name: cut, body: pax(["path", long]) }, { name: cut }))).toMatchObject({ name: long });
    expect(await first(tar({ type: "L", body: `${long}\0` }, { name: cut }))).toMatchObject({ name: long });
    expect(await first(tar({ type: "x", body: pax(["comment", LATIN]) }, { name: "a" }))).toMatchObject({ name: "a" });
  });
});

describe("the time of a PAX header", () => {
  const timeOf = async (value: string): Promise<unknown> => ((await first(tar({ type: "x", body: pax(["mtime", value]) }, {}))) as { modified: Date }).modified.getTime();

  it("is a decimal number, and each other text leaves the time of the header", async () => {
    expect(await Promise.all(["12", "12.5", "-3", "1700000000.123456789"].map(timeOf))).toEqual([12_000, 12_500, -3000, 1_700_000_000_123]);
    expect(await Promise.all(["", "0x10", " 12", "1e3", "Infinity", "1.", ".5"].map(timeOf))).toEqual(Array(7).fill(1_000_000));
  });
});

describe("a sparse file", () => {
  it("has the name and the size that other programs extract", async () => {
    const sparse = pax(["GNU.sparse.major", "1"], ["GNU.sparse.name", "../real"], ["GNU.sparse.realsize", "1000000"]);
    expect(await first(tar({ type: "x", body: sparse }, { name: "GNUSparseFile.1/real", body: "x".repeat(512) }))).toMatchObject({ name: "../real", size: 1_000_000, kind: "other" });
    const old = { type: "S", magic: "ustar  \0", body: "x", at: [[386, "0"], [398, "1"], [483, "00003641100\0"]] } as const;
    expect(await first(tar(old))).toMatchObject({ kind: "other", size: 0o3641100 });
    expect(await first(tar({ ...old, at: [[483, "0000000000x\0"]] }))).toBe("bad-record");
  });

  it("counts its holes for the limit of the total, and keeps the place of the next entry", async () => {
    const sparse = pax(["GNU.sparse.name", "s"], ["GNU.sparse.realsize", "5000"]);
    const archive = tar({ type: "x", body: sparse }, { body: "x" }, { name: "next" });
    const size = sparse.length + 5000;
    expect(await listTarEntries([archive], { totalBytes: size - 1 })).toMatchObject({ ok: false, error: { kind: "limit" } });
    expect(await listTarEntries([archive], { totalBytes: size })).toMatchObject({ ok: true, entries: [{ name: "s" }, { name: "next" }] });
  });

  it("is refused with no name, with a wrong size, and with a name for each entry", async () => {
    expect(await first(tar({ type: "x", body: pax(["GNU.sparse.name", ""]) }, {}))).toBe("bad-record");
    expect(await first(tar({ type: "x", body: pax(["GNU.sparse.realsize", "0x10"]) }, {}))).toBe("bad-record");
    expect(await first(tar({ type: "g", body: pax(["GNU.sparse.name", "a"]) }, {}))).toBe("bad-record");
  });

  const version = spawnSync("tar", ["--version"], { encoding: "utf8" });
  const hasGnuTar = version.status === 0 && version.stdout.includes("GNU tar");
  let folder = "";
  beforeAll(() => void (folder = mkdtempSync(join(tmpdir(), "files-tar-"))));
  afterAll(() => rmSync(folder, { recursive: true, force: true }));

  it.skipIf(!hasGnuTar).each([["posix", "0.1"], ["posix", "1.0"], ["gnu", undefined]])("of GNU tar has the name and the size of the list of GNU tar: %s %s", async (format, sparse) => {
    const file = openSync(join(folder, "holes.bin"), "w");
    writeSync(file, "data", 600_000);
    ftruncateSync(file, 1_000_000);
    closeSync(file);
    const made = spawnSync("tar", ["--sparse", `--format=${format}`, ...(sparse === undefined ? [] : [`--sparse-version=${sparse}`]), "-cf", "s.tar", "holes.bin"], { cwd: folder, encoding: "utf8" });
    expect([made.status, made.stderr]).toEqual([0, ""]);
    expect(await first(readFileSync(join(folder, "s.tar")))).toMatchObject({ name: "holes.bin", size: 1_000_000, kind: "other" });
  });
});

describe("a header", () => {
  it("with no magic is refused when it has bytes in the area of the prefix", async () => {
    expect(await first(tar({ magic: "\0", at: [[345, "evil"]] }))).toBe("bad-record");
    expect(await first(tar({ magic: "\0", at: [[499, "x"]] }))).toBe("bad-record");
    expect(await first(tar({ magic: "\0" }))).toMatchObject({ name: "a.txt" });
  });

  it("can have the sum of signed bytes, as old programs wrote it", async () => {
    expect(await first(tar({ name: "é", signed: true }))).toMatchObject({ name: "é" });
    expect(await first(tar({ name: "é", signed: true, at: [[0, "ü"]] }))).toMatchObject({ name: "ü" });
  });
});

describe("the work of a list", () => {
  it("has a limit for the records of one PAX header", async () => {
    const records = (count: number): Buffer => tar({ type: "x", body: Buffer.from("5 a=\n".repeat(count)) }, {});
    expect(await first(records(16_384))).toMatchObject({ name: "a.txt" });
    expect(await first(records(16_385))).toBe("limit");
  });

  it("is a RangeError for a limit that stops nothing", async () => {
    await expect(listTarEntries([tar({})], { entries: Number.NaN })).rejects.toThrow(RangeError);
    await expect(listTarEntries([tar({})], { totalBytes: -1 })).rejects.toThrow(RangeError);
  });

  it("names the cause of a source with only zeros", async () => {
    const result = await listTarEntries([Buffer.alloc(2 * 1024 * 1024)]);
    expect(result).toMatchObject({ ok: false, error: { kind: "limit", message: expect.stringContaining("of zeros") } });
  });

  it("stops the source of a tar.gz after the end of the archive", async () => {
    let closed = false;
    let read = 0;
    const archive = gzipSync(Buffer.concat([tar({}), Buffer.alloc(20_000_000)]), { level: 0 });
    async function* source(): AsyncGenerator<Uint8Array> {
      try {
        for (; read < archive.length; read += 10_000) yield archive.subarray(read, read + 10_000);
      } finally {
        closed = true;
      }
    }
    const result: TarListResult = await listTarEntries(source());
    expect(result).toMatchObject({ ok: true, entries: [{ name: "a.txt" }] });
    await expect.poll(() => closed).toBe(true);
    // The inflater holds some chunks. Without its release, it reads the source to the end or stays open
    expect(read).toBeLessThan(2_000_000);
  });
});

describe("the signal of a list", () => {
  const reason = new Error("stop");

  it("stops the list before its first chunk and between two chunks", async () => {
    let read = 0;
    const source = function* (stop: AbortController): Generator<Uint8Array> {
      for (;;) {
        if (++read === 3) stop.abort(reason);
        yield tar({});
      }
    };
    await expect(listTarEntries(source(new AbortController()), { signal: AbortSignal.abort(reason) })).rejects.toBe(reason);
    expect(read).toBe(0);
    const stop = new AbortController();
    const bodies = function* (): Generator<Uint8Array> {
      yield tar({ body: new Uint8Array(1_000_000) }).subarray(0, 512);
      yield* source(stop);
    };
    await expect(listTarEntries(bodies(), { signal: stop.signal })).rejects.toBe(reason);
    expect(read).toBe(3);
  });

  it("closes a Node stream when the signal aborted before the list", async () => {
    // The stream has no reader, so its own error must not end the process
    const missing = createReadStream(join(tmpdir(), "files-tar-safety-missing", "a.tar"));
    const idle = new Readable({ read: () => undefined });
    for (const source of [missing, idle]) {
      await expect(listTarEntries(source, { signal: AbortSignal.abort(reason) })).rejects.toBe(reason);
      expect(source.destroyed).toBe(true);
    }
  });

  it.each([["tar", (bytes: Buffer): Buffer => bytes], ["tar.gz", (bytes: Buffer): Buffer => gzipSync(bytes)]] as const)("stops a Node stream that gives no more data: %s", async (_name, form) => {
    const stalled = new Readable({ read: () => undefined });
    stalled.push(form(tar({ name: "a.txt", body: "text" })).subarray(0, 20));
    const stop = new AbortController();
    setTimeout(() => stop.abort(reason), 10);
    await expect(listTarEntries(stalled, { signal: stop.signal })).rejects.toBe(reason);
    expect(stalled.destroyed).toBe(true);
  });
});
