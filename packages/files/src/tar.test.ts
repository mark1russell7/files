import { seedOf } from "@mark1russell7/rigor-generators";
import { gzipSync } from "node:zlib";

import fc from "fast-check";
import { entries as nodeTarEntries } from "tar";
import { describe, expect, it } from "vitest";

import { DEFAULT_TAR_LIMITS, TAR_ERROR_KINDS, listTarEntries, type TarEntryInfo, type TarListResult } from "./archive.ts";

/** One header for the test writer, with each field as text or bytes. */
interface TestHeader {
  readonly name?: string;
  readonly type?: string;
  readonly body?: string | Uint8Array;
  readonly link?: string;
  readonly mode?: string;
  readonly mtime?: string | Uint8Array;
  /** A size field that is not the size of the body. */
  readonly size?: string | Uint8Array;
  readonly magic?: string;
  readonly prefix?: string;
  /** Bytes to write in the header before the sum: an offset and a value. */
  readonly bytes?: ReadonlyArray<readonly [number, number]>;
  /** Added to the sum. The default is 0. */
  readonly wrongSum?: number;
}

const utf8 = new TextEncoder();
const octal = (value: number, width: number): string => `${value.toString(8).padStart(width - 1, "0")}\0`;

/** This function writes one header and its body, with no check. */
function record(header: TestHeader): Buffer {
  const body = typeof header.body === "string" ? utf8.encode(header.body) : (header.body ?? new Uint8Array(0));
  const block = Buffer.alloc(512);
  const put = (value: string | Uint8Array, at: number, width: number): void => void block.set((typeof value === "string" ? utf8.encode(value) : value).subarray(0, width), at);
  put(header.name ?? "a.txt", 0, 100);
  put(header.mode ?? octal(0o644, 8), 100, 8);
  put(octal(0, 8), 108, 8);
  put(octal(0, 8), 116, 8);
  put(header.size ?? octal(body.length, 12), 124, 12);
  put(header.mtime ?? octal(1_700_000_000, 12), 136, 12);
  put(header.type ?? "0", 156, 1);
  put(header.link ?? "", 157, 100);
  put(header.magic ?? "ustar\x0000", 257, 8);
  put(header.prefix ?? "", 345, 155);
  for (const [at, value] of header.bytes ?? []) block[at] = value;
  block.fill(0x20, 148, 156);
  const sum = block.reduce((all, byte) => all + byte, 0) + (header.wrongSum ?? 0);
  block.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, "latin1");
  return Buffer.concat([block, body, Buffer.alloc((512 - (body.length % 512)) % 512)]);
}

/** This function writes an archive with its two blocks of zeros. */
const tar = (...headers: readonly TestHeader[]): Buffer => Buffer.concat([...headers.map(record), Buffer.alloc(1024)]);

/** This function writes the records of a PAX header. */
function pax(fields: Readonly<Record<string, string>>): string {
  return Object.entries(fields)
    .map(([key, value]) => {
      const rest = utf8.encode(` ${key}=${value}\n`).length;
      let length = rest + 1;
      while (String(length).length + rest !== length) length = String(length).length + rest;
      return `${length} ${key}=${value}\n`;
    })
    .join("");
}

/** This function gives the bytes in chunks of `size`. */
function* chunks(bytes: Uint8Array, size: number): Generator<Uint8Array> {
  for (let at = 0; at < bytes.length; at += size) yield bytes.subarray(at, at + size);
}

const list = (bytes: Uint8Array): Promise<TarListResult> => listTarEntries([bytes]);

async function entriesOf(bytes: Uint8Array): Promise<readonly TarEntryInfo[]> {
  const result = await list(bytes);
  if (!result.ok) throw new Error(`${result.error.kind}: ${result.error.message}`);
  return result.entries;
}

async function errorOf(bytes: Uint8Array): Promise<string> {
  const result = await list(bytes);
  return result.ok ? "ok" : result.error.kind;
}

const NODE_TAR_KINDS: Readonly<Record<string, string>> = { File: "file", OldFile: "file", ContiguousFile: "file", Directory: "directory", SymbolicLink: "symlink", Link: "hardlink" };

/** The list of `tar` (node-tar) with its strict check, or `undefined` for a refused archive. */
async function nodeTarList(bytes: Uint8Array): Promise<unknown[][] | undefined> {
  const found: unknown[][] = [];
  try {
    for await (const entry of nodeTarEntries(bytes, { strict: true })) {
      const time = entry.mtime?.getTime() ?? Number.NaN;
      found.push([entry.path, NODE_TAR_KINDS[entry.type] ?? "other", entry.size, entry.mode ?? null, Number.isNaN(time) ? null : time, entry.linkpath ?? null]);
    }
    return found;
  } catch {
    return undefined;
  }
}

const rows = (result: TarListResult): unknown[] | undefined => (result.ok ? result.entries.map((e) => [e.name, e.kind, e.size, e.mode, e.modified?.getTime() ?? null, e.linkTarget]) : undefined);

describe("listTarEntries", () => {
  it("gives each kind of entry with its fields, and skips the bodies", async () => {
    const bytes = tar(
      { name: "dir/", type: "5", mode: octal(0o755, 8) },
      { name: "dir/a.txt", body: "x".repeat(1300), mode: octal(0o100600, 8) },
      { name: "link", type: "2", link: "dir/a.txt" },
      { name: "hard", type: "1", link: "dir/a.txt" },
      { name: "fifo", type: "6" },
      { name: "old-folder/", type: "0" },
    );
    const modified = new Date(1_700_000_000_000);
    expect(await entriesOf(bytes)).toEqual([
      { name: "dir/", kind: "directory", size: 0, mode: 0o755, modified, linkTarget: null },
      { name: "dir/a.txt", kind: "file", size: 1300, mode: 0o600, modified, linkTarget: null },
      { name: "link", kind: "symlink", size: 0, mode: 0o644, modified, linkTarget: "dir/a.txt" },
      { name: "hard", kind: "hardlink", size: 0, mode: 0o644, modified, linkTarget: "dir/a.txt" },
      { name: "fifo", kind: "other", size: 0, mode: 0o644, modified, linkTarget: null },
      { name: "old-folder/", kind: "directory", size: 0, mode: 0o644, modified, linkTarget: null },
    ]);
  });

  it("gives the same list for a tar.gz, and for chunks of each size", async () => {
    const bytes = tar({ name: "x", type: "x", body: pax({ path: "ü/long.txt", mtime: "1.5" }) }, { body: "y".repeat(700) }, { name: "b" });
    const expected = await entriesOf(bytes);
    expect(expected.map((entry) => [entry.name, entry.modified?.getTime()])).toEqual([["ü/long.txt", 1500], ["b", 1_700_000_000_000]]);
    for (const input of [bytes, gzipSync(bytes)]) {
      for (const size of [1, 7, 511, 512, 513, 5000]) expect(await listTarEntries(chunks(input, size))).toEqual({ ok: true, entries: expected });
    }
  });

  it("reads a name from the prefix, from the PAX header and from the GNU long names", async () => {
    const long = "n".repeat(150);
    expect((await entriesOf(tar({ prefix: "p/q", name: "f" })))[0]?.name).toBe("p/q/f");
    expect((await entriesOf(tar({ prefix: "p", name: "f", magic: "ustar  \0" })))[0]?.name).toBe("f");
    expect((await entriesOf(tar({ type: "L", body: `${long}\0` }, { type: "K", body: `t${long}\0` }, { name: "cut", type: "2", link: "cut" })))[0]).toMatchObject({ name: long, linkTarget: `t${long}` });
    // The header changes only the next entry
    expect((await entriesOf(tar({ type: "x", body: pax({ path: "one", size: "0" }) }, { name: "a" }, { name: "b" }))).map((entry) => entry.name)).toEqual(["one", "b"]);
  });

  it("gives an archive with no entries for zeros of up to 1 MiB, and refuses other bytes after them", async () => {
    for (const size of [512, 1024, 10_240, 1024 * 1024]) {
      expect(await list(Buffer.alloc(size))).toEqual({ ok: true, entries: [] });
      expect(await list(gzipSync(Buffer.alloc(size)))).toEqual({ ok: true, entries: [] });
    }
    expect(await errorOf(Buffer.alloc(1024 * 1024 + 1))).toBe("limit");
    expect(await errorOf(Buffer.concat([Buffer.alloc(1024), Buffer.from("x")]))).toBe("not-tar");
    expect(await errorOf(new Uint8Array(0))).toBe("not-tar");
    expect(await errorOf(utf8.encode("text"))).toBe("not-tar");
    expect(await errorOf(utf8.encode("text ".repeat(200)))).toBe("not-tar");
  });

  it("gives hostile names and links as they are: the caller checks them", async () => {
    const found = await entriesOf(tar({ name: "../../evil" }, { name: "/etc/evil" }, { name: "..\\evil" }, { name: "l", type: "2", link: "/etc" }));
    expect(found.map((entry) => entry.linkTarget ?? entry.name)).toEqual(["../../evil", "/etc/evil", "..\\evil", "/etc"]);
  });

  it("stops at each limit, before it reads the body", async () => {
    let read = 0;
    let closed = false;
    async function* source(): AsyncGenerator<Uint8Array> {
      try {
        yield record({ name: "a", size: octal(5000, 12) }).subarray(0, 512);
        for (;;) {
          read++;
          yield Buffer.alloc(512);
        }
      } finally {
        closed = true;
      }
    }
    expect(await listTarEntries(source(), { totalBytes: 4999 })).toMatchObject({ ok: false, error: { kind: "limit", entry: "a" } });
    expect([read, closed]).toEqual([0, true]);

    const three = tar({ name: "a", body: "12" }, { name: "b", type: "5" }, { name: "c", body: "3" });
    expect(await listTarEntries([three], { entries: 3, totalBytes: 3 })).toMatchObject({ ok: true });
    expect(await listTarEntries([three], { entries: 2 })).toMatchObject({ ok: false, error: { kind: "limit" } });
    expect(await listTarEntries([three], { totalBytes: 2 })).toMatchObject({ ok: false, error: { kind: "limit", entry: "c" } });
    // A device cannot hide its bytes, and a list of global headers ends too
    expect(await listTarEntries([tar({ type: "D", size: octal(600, 12), body: "x".repeat(600) })], { totalBytes: 599 })).toMatchObject({ ok: false, error: { kind: "limit" } });
    expect(await listTarEntries([tar({ type: "g" }, { type: "g" }, { type: "g" })], { entries: 2 })).toMatchObject({ ok: false, error: { kind: "limit" } });
    expect(await errorOf(tar({ type: "x", body: new Uint8Array(1024 * 1024 + 1) }, {}))).toBe("limit");
    expect(DEFAULT_TAR_LIMITS).toEqual({ entries: 65_535, totalBytes: 1024 ** 3 });
  });

  it("stops a gzip bomb at the limit, before it inflates the rest", async () => {
    // An endless source: gzip data can have many members
    const zeros = gzipSync(Buffer.alloc(1024 * 1024));
    let members = 0;
    async function* source(): AsyncGenerator<Uint8Array> {
      yield gzipSync(record({ name: "big", size: octal(2 ** 32, 12) }).subarray(0, 512));
      for (;;) {
        members++;
        yield zeros;
      }
    }
    expect(await listTarEntries(source(), { totalBytes: 1000 })).toMatchObject({ ok: false, error: { kind: "limit", entry: "big" } });
    expect(members).toBeLessThan(200);
  });

  it("gives a typed error for damaged and cut bytes", async () => {
    const good = tar({ name: "a", body: "x".repeat(600) });
    expect(await errorOf(tar({ name: "a", wrongSum: 1 }))).toBe("not-tar");
    expect(await errorOf(tar({ name: "a" }, { name: "b", wrongSum: 1 }))).toBe("bad-record");
    expect(await errorOf(good.subarray(0, 700))).toBe("truncated");
    expect(await errorOf(tar({ type: "x", body: pax({ path: "a" }) }, {}).subarray(0, 600))).toBe("truncated");
    const zipped = gzipSync(good);
    expect(await errorOf(zipped.subarray(0, 30))).toBe("truncated");
    const damaged = Buffer.from(zipped);
    damaged.fill(0xff, 10, 20);
    expect(await errorOf(damaged)).toBe("gunzip");
  });

  it("rejects with the error of the source, and closes the source", async () => {
    let closed = 0;
    async function* source(first: Uint8Array): AsyncGenerator<Uint8Array> {
      try {
        yield first;
        throw new Error("the disk is gone");
      } finally {
        closed++;
      }
    }
    const bytes = tar({ name: "a", body: "x".repeat(2000) });
    await expect(listTarEntries(source(bytes.subarray(0, 600)))).rejects.toThrow("the disk is gone");
    await expect(listTarEntries(source(gzipSync(bytes).subarray(0, 40)))).rejects.toThrow("the disk is gone");
    expect(closed).toBe(2);
  });

  // Each case is an archive that two tar programs read in two ways: one of them can miss an entry
  it.each<[string, readonly TestHeader[]]>([
    ["a link with a body", [{ type: "2", link: "x", body: "y" }]],
    ["a folder with a PAX size", [{ type: "x", body: pax({ size: "512" }) }, { name: "d", type: "5" }]],
    ["a file with a body and the name of a folder", [{ name: "d/", body: "y" }]],
    ["a size with another character", [{ size: "0000000000x" }]],
    ["a negative size", [{ size: new Uint8Array(12).fill(0xff) }]],
    ["a PAX size that is not decimal", [{ type: "x", body: pax({ size: "0x10" }) }, {}]],
    ["a PAX record with a wrong length", [{ type: "x", body: "99 path=a\n" }, {}]],
    ["a PAX record with no value", [{ type: "x", body: "8 path\n\n" }, {}]],
    ["two PAX headers", [{ type: "x", body: pax({ path: "a" }) }, { type: "x", body: pax({ path: "b" }) }, {}]],
    ["two GNU long names", [{ type: "L", body: "a" }, { type: "L", body: "b" }, {}]],
    ["a GNU long name after a PAX header", [{ type: "x", body: pax({ mtime: "1" }) }, { type: "L", body: "b" }, {}]],
    ["a PAX name after a GNU long name", [{ type: "L", body: "b" }, { type: "x", body: pax({ path: "a" }) }, {}]],
    ["a global PAX path", [{ type: "g", body: pax({ path: "a" }) }, {}]],
    ["a global PAX size", [{ type: "g", body: pax({ size: "512" }) }, {}]],
    ["a prefix with an unknown magic", [{ prefix: "p", magic: "ustar 00" }]],
    ["a sparse extension with no GNU magic", [{ type: "S", bytes: [[482, 1]] }]],
    ["a sparse extension of a file", [{ magic: "ustar  \0", bytes: [[482, 1], [386, 1]] }]],
    ["a header with no name", [{ name: "" }]],
    ["a link with no target", [{ type: "2" }]],
  ])("refuses %s", async (_name, headers) => {
    const bytes = tar(...headers, { name: "next" });
    expect(await errorOf(bytes)).toBe("bad-record");
    expect(await nodeTarList(bytes)).toBeUndefined();
  });

  it("gives a sparse file as another kind, and reads its extension blocks", async () => {
    const used: Array<readonly [number, number]> = [386, 398, 410, 422, 434, 446, 458, 470].map((at) => [at, 0x30]);
    const extension = Buffer.alloc(512);
    for (let i = 0; i < 42; i++) extension[i * 12] = 0x30;
    const more = Buffer.from(extension);
    more[504] = 1;
    const header = record({ name: "s", type: "S", magic: "ustar  \0", size: octal(3, 12), bytes: [...used, [482, 1]] });
    const body = Buffer.concat([Buffer.from("abc"), Buffer.alloc(509)]);
    const bytes = Buffer.concat([header, more, extension, body, tar({ name: "next" })]);
    expect((await entriesOf(bytes)).map((entry) => [entry.name, entry.kind])).toEqual([["s", "other"], ["next", "file"]]);
    expect(rows(await list(bytes))).toEqual(await nodeTarList(bytes));
    expect(await errorOf(Buffer.concat([header, more]))).toBe("truncated");
    more[0] = 0;
    expect(await errorOf(Buffer.concat([header, more, extension, body]))).toBe("bad-record");
    expect((await entriesOf(tar({ type: "x", body: pax({ "GNU.sparse.major": "1" }) }, { name: "p" })))[0]?.kind).toBe("other");
  });

  it("reads numbers in base 256, and gives null for a time or a mode that is not valid", async () => {
    const large = new Uint8Array(12);
    large.set([0x80, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 2]);
    const before = new Uint8Array(12).fill(0xff);
    expect(await entriesOf(tar({ mtime: large }, { mtime: before }, { mtime: "x", mode: "x" }))).toMatchObject([
      { modified: new Date(258_000) },
      { modified: new Date(-1000) },
      { modified: null, mode: null },
    ]);
    expect((await entriesOf(tar({ size: large, body: "z".repeat(258) }, { name: "b" }))).map((entry) => entry.size)).toEqual([258, 0]);
  });

  it("gives an entry of the kind other for a type that it does not know, and for the label of a volume", async () => {
    const bytes = tar({ name: "label", type: "V" }, { name: "new", type: "Z", body: "x".repeat(600) }, { name: "inode", type: "I" }, { name: "part", type: "M", body: "y" }, { name: "b" });
    expect((await entriesOf(bytes)).map((entry) => [entry.name, entry.kind, entry.size])).toEqual([
      ["label", "other", 0],
      ["new", "other", 600],
      ["inode", "other", 0],
      ["part", "other", 1],
      ["b", "file", 0],
    ]);
  });

  it("refuses other bytes after one block of zeros, and takes one block at the end of the source", async () => {
    const one = record({ name: "a" });
    const zeros = Buffer.alloc(512);
    expect(await errorOf(Buffer.concat([one, zeros, tar({ name: "hidden" })]))).toBe("bad-record");
    for (const end of [[], [zeros], [zeros, zeros], [zeros, zeros, tar({ name: "later" })]]) {
      expect((await entriesOf(Buffer.concat([one, ...end]))).map((entry) => entry.name)).toEqual(["a"]);
    }
  });

  it("stops at a limit for headers of each type that have no body", async () => {
    // Each source has no end, so a reader with no limit does not come back
    const endless = async (header: Buffer, first: Buffer = header): Promise<[string, number]> => {
      let blocks = 0;
      function* source(): Generator<Uint8Array> {
        yield first;
        while (++blocks < 20_000) yield header;
      }
      const result = await listTarEntries(source(), { entries: 10 });
      return [result.ok ? "ok" : result.error.kind, blocks];
    };
    for (const type of ["V", "Z", "0", "x", "X", "g", "L", "K"]) {
      const [kind, blocks] = await endless(record({ name: "h", type }));
      expect([type, kind]).toEqual([type, "limit"]);
      expect(blocks).toBeLessThan(1100);
    }
    const used: Array<readonly [number, number]> = [386, 398, 410, 422, 434, 446, 458, 470].map((at) => [at, 0x30]);
    const extension = Buffer.alloc(512);
    for (let i = 0; i < 42; i++) extension[i * 12] = 0x30;
    extension[504] = 1;
    const [kind, blocks] = await endless(extension, record({ name: "s", type: "S", magic: "ustar  \0", bytes: [...used, [482, 1]] }));
    expect(kind).toBe("limit");
    expect(blocks).toBeLessThan(1100);
  });

  it("does not stop an archive with all its headers for each entry", async () => {
    const one = [{ type: "x", body: pax({ mtime: "1" }) }, { name: "a" }];
    const long = [{ type: "L", body: "long" }, { type: "K", body: "target" }, { type: "x", body: pax({ mtime: "1" }) }, { name: "l", type: "2", link: "t" }];
    const bytes = tar(...Array.from({ length: 1000 }, () => [...one, ...long]).flat());
    expect(await listTarEntries([bytes], { entries: 2000 })).toMatchObject({ ok: true });
  });

  describe("next to node-tar, on random archives", () => {
    /** The mode of the headers with an unknown type. No other header of these archives has it. */
    const UNKNOWN_MODE = 0o1234;
    const name = fc.constantFrom("a", "d/", "d/b", "../x", "/abs", "ü", "", "n".repeat(100));
    const field = fc.constantFrom("path", "linkpath", "size", "mtime", "mode", "uid", "comment", "GNU.sparse.major");
    const value = fc.constantFrom("a", "d/", "0", "1", "512", "-1", "1.5", "x", "", "a\0b", "a=b", "420", "1e30");
    const header = fc.oneof(
      { weight: 4, arbitrary: fc.record({ name, type: fc.constantFrom("0", "0", "0", "5", "\0", "7"), body: fc.constantFrom("", "", "y", "z".repeat(512), "w".repeat(700)) }) },
      { weight: 2, arbitrary: fc.record({ name, type: fc.constantFrom("1", "2", "3", "6", "D", "S"), link: fc.constantFrom("", "a", "/etc", "../..") }) },
      { weight: 1, arbitrary: fc.record({ name: fc.constantFrom("a", "d/b"), type: fc.constantFrom("V", "Z", "I"), mode: fc.constant(octal(UNKNOWN_MODE, 8)) }) },
      { weight: 2, arbitrary: fc.record({ type: fc.constantFrom("x", "x", "X", "g"), body: fc.dictionary(field, value, { maxKeys: 2 }).filter((fields) => fields["mtime"] !== "").map(pax) }) },
      { weight: 2, arbitrary: fc.record({ type: fc.constantFrom("L", "K"), body: fc.constantFrom("long", "long/", "", "long\0x", "l".repeat(600)) }) },
      { weight: 1, arbitrary: fc.record({ name, prefix: fc.constantFrom("", "p", "p".repeat(140)), magic: fc.constantFrom("ustar\x0000", "ustar  \0", "ustar 00", "\0") }).filter((one) => one.magic !== "\0" || one.prefix === "") },
      { weight: 1, arbitrary: fc.record({ size: fc.constantFrom("", " 1 ", "1x", "00000000001", "7777"), mtime: fc.constantFrom("", "x", " 17", "77777777777"), mode: fc.constantFrom("", "644", " 755 ", "x") }) },
    ) as fc.Arbitrary<TestHeader>;

    it("gives the same list, or refuses the same archive", async () => {
      // node-tar refuses empty extended headers with no end mark after them. Such an archive has no entry in the two lists.
      let accepted = 0;
      await fc.assert(
        fc.asyncProperty(fc.array(header, { minLength: 1, maxLength: 5 }), fc.boolean(), async (headers, ended) => {
          const bytes = Buffer.concat([...headers.map(record), Buffer.alloc(ended || headers.every((one) => one.body === "") ? 1024 : 0)]);
          const found = await nodeTarList(bytes);
          // node-tar drops each type that it does not know. The mode of these headers marks their entries here.
          const result = rows(await list(bytes));
          // node-tar gives an entry with no name when the PAX path is empty and the header has a prefix. The list refuses it.
          const expected = found?.some((row) => row[0] === "") ? undefined : found;
          if (expected !== undefined) accepted++;
          expect(result?.filter((row) => (row as unknown[])[3] !== UNKNOWN_MODE)).toEqual(expected);
        }),
        { numRuns: 3000, seed: seedOf("gives the same list") },
      );
      // The random archives must reach the two sides
      expect(accepted).toBeGreaterThan(300);
      expect(accepted).toBeLessThan(2700);
    });

    it("never throws, and never gives a list that node-tar does not give, for each prefix and each changed byte", async () => {
      const good = tar({ type: "x", body: pax({ path: "one", mtime: "3" }) }, { name: "a", body: "xy" }, { type: "L", body: "two" }, { name: "l", type: "2", link: "t" });
      // node-tar reads an empty time as 1970. The list takes the time of the header, as for each other time that is not a number
      const time = good.indexOf("mtime=3") + "mtime=".length;
      for (let at = 0; at < good.length; at += 1) {
        for (const change of at === time ? [0x31, 0xff] : [0x00, 0x31, 0xff]) {
          const bytes = Buffer.from(good);
          bytes[at] = change;
          const result = await list(bytes);
          if (!result.ok) expect(TAR_ERROR_KINDS).toContain(result.error.kind);
          else expect(rows(result)).toEqual(await nodeTarList(bytes));
        }
        const cut = await list(good.subarray(0, at));
        if (cut.ok) expect(rows(cut)).toEqual(await nodeTarList(good.subarray(0, at)));
      }
    }, 60_000);
  });
});
