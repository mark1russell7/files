import { afterEach, describe, expect, it, vi } from "vitest";
import { listZipEntries, readZipEntries, streamZipEntry, writeZipEntries } from "./archive.ts";

/**
 * Each check of a record of a ZIP archive, with an archive that differs in one field. A reader of untrusted bytes gives a typed error for
 * each such field. Without one of the checks, a reader gives wrong bytes or throws an error of `DataView`.
 */

/** The lengths that the inflater of `node:zlib` claims, in the order of the entries. No test can hold an archive of 4 GiB. */
const claimed = vi.hoisted(() => ({ lengths: undefined as number[] | undefined, count: 0 }));

vi.mock("node:zlib", async (load) => {
  const zlib = await load<typeof import("node:zlib")>();
  return {
    ...zlib,
    deflateRawSync: (...args: Parameters<typeof zlib.deflateRawSync>) => {
      const length = claimed.lengths?.[claimed.count++];
      return length === undefined ? zlib.deflateRawSync(...args) : length;
    },
  };
});

afterEach(() => {
  vi.unstubAllGlobals();
  claimed.lengths = undefined;
  claimed.count = 0;
});

const text = (value: string): Uint8Array => new TextEncoder().encode(value);
const viewOf = (bytes: Uint8Array): DataView => new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

/** The sizes of the records without their names: the end record, a central record and a local header. */
const END = 22;
const CENTRAL = 46;
const LOCAL = 30;

/** The offsets of the records of an archive with one entry. */
interface Offsets {
  readonly end: number;
  readonly central: number;
}

/** This function gives an archive with the stored entry `a`, after a change of some fields. */
function archiveWith(change: (view: DataView, at: Offsets) => void, modified: Date | null = null): Uint8Array {
  const archive = writeZipEntries([{ name: "a", bytes: text("hello"), method: 0, modified }]);
  const end = archive.length - END;
  change(viewOf(archive), { end, central: viewOf(archive).getUint32(end + 16, true) });
  return archive;
}

/** This function gives the kind of the error of each reader, or `ok`. */
function kinds(archive: Uint8Array): { read: string; list: string; stream: string } {
  const kind = (result: { ok: true } | { ok: false; error: { kind: string } }): string => (result.ok ? "ok" : result.error.kind);
  return { read: kind(readZipEntries(archive)), list: kind(listZipEntries(archive)), stream: kind(streamZipEntry(archive, "a")) };
}

describe("a field of a record that is not valid", () => {
  it("is not in the archive of these tests before the change", () => {
    expect(kinds(archiveWith(() => undefined))).toEqual({ read: "ok", list: "ok", stream: "ok" });
  });

  it.each<[name: string, kind: string, change: (view: DataView, at: Offsets) => void]>([
    ["the size of the central directory goes past the end record", "truncated", (view, { end }) => view.setUint32(end + 12, view.getUint32(end + 12, true) + 1, true)],
    ["the offset of the central directory goes past the end record", "truncated", (view, { end }) => view.setUint32(end + 16, end + 1, true)],
    ["the signature of a central record is wrong", "bad-record", (view, { central }) => view.setUint32(central, 0x02014b51, true)],
    ["the name of a central record goes past the end record", "truncated", (view, { central }) => view.setUint16(central + 28, 2, true)],
    ["the extra field of a central record goes past the end record", "truncated", (view, { central }) => view.setUint16(central + 30, 1, true)],
    ["the comment of a central record goes past the end record", "truncated", (view, { central }) => view.setUint16(central + 32, 1, true)],
    ["the count of entries has the value of ZIP64", "zip64", (view, { end }) => [8, 10].forEach((field) => view.setUint16(end + field, 0xffff, true))],
    ["the size of the central directory has the value of ZIP64", "zip64", (view, { end }) => view.setUint32(end + 12, 0xffffffff, true)],
    ["the compressed size of an entry has the value of ZIP64", "zip64", (view, { central }) => view.setUint32(central + 20, 0xffffffff, true)],
    ["the size of an entry has the value of ZIP64", "zip64", (view, { central }) => view.setUint32(central + 24, 0xffffffff, true)],
    ["the offset of an entry has the value of ZIP64", "zip64", (view, { central }) => view.setUint32(central + 42, 0xffffffff, true)],
    ["the entry is encrypted", "encrypted", (view, { central }) => view.setUint16(central + 8, 0x0801, true)],
    ["the method is not known", "method", (view, { central }) => view.setUint16(central + 10, 12, true)],
    ["the count of the disk differs from the count of the archive", "multi-disk", (view, { end }) => view.setUint16(end + 8, 2, true)],
    ["the central directory is on a second disk", "multi-disk", (view, { end }) => view.setUint16(end + 6, 1, true)],
  ])("gives one error in each reader: %s", (_name, kind, change) => {
    expect(kinds(archiveWith(change))).toEqual({ read: kind, list: kind, stream: kind });
  });

  it("gives an error for a record that the count promises and that is not there", () => {
    const two = archiveWith((view, { end }) => [8, 10].forEach((field) => view.setUint16(end + field, 2, true)));
    expect(kinds(two)).toMatchObject({ read: "truncated", list: "truncated" });
    // The stream reads the records up to its entry, so another name reads all of them
    expect(streamZipEntry(two, "b")).toMatchObject({ ok: false, error: { kind: "truncated" } });
  });

  it.each<[name: string, kind: string, change: (view: DataView, at: Offsets) => void]>([
    ["the local header goes past the end of the bytes", "truncated", (view, { central, end }) => view.setUint32(central + 42, end + END - LOCAL + 1, true)],
    ["the signature of the local header is wrong", "bad-record", (view) => view.setUint32(0, 0x04034b51, true)],
    ["the data goes past the end of the bytes", "truncated", (view, { central }) => [20, 24].forEach((field) => view.setUint32(central + field, 1000, true))],
    ["the name of the local header moves the data past the end of the bytes", "truncated", (view) => view.setUint16(26, 1000, true)],
    ["a stored entry has two sizes", "size", (view, { central }) => view.setUint32(central + 24, 4, true)],
  ])("gives an error in the two readers of the data: %s", (_name, kind, change) => {
    expect(kinds(archiveWith(change))).toEqual({ read: kind, list: "ok", stream: kind });
  });

  it("gives the bytes of an entry whose data ends at the last byte, because each check has the exact border", () => {
    // The data of the entry is the end of the archive: the local header is a second copy after the end record, in its comment
    const archive = archiveWith(() => undefined);
    const local = archive.slice(0, LOCAL + 1 + 5);
    const longer = new Uint8Array(archive.length + local.length);
    longer.set(archive);
    longer.set(local, archive.length);
    const end = archive.length - END;
    viewOf(longer).setUint16(end + 20, local.length, true);
    viewOf(longer).setUint32(viewOf(longer).getUint32(end + 16, true) + 42, archive.length, true);
    const result = readZipEntries(longer);
    expect(result.ok && new TextDecoder().decode(result.entries[0]?.bytes)).toBe("hello");
  });
});

describe("the time of an entry", () => {
  const timeOf = (archive: Uint8Array): string | null | undefined => {
    const result = listZipEntries(archive);
    return result.ok ? (result.entries[0]?.modified?.toISOString() ?? null) : undefined;
  };

  /** This function gives the time of an entry with these DOS fields and no extended timestamp. */
  const dos = (month: number, day: number, hour: number, minute: number, second: number): string | null | undefined =>
    timeOf(
      archiveWith((view, { central }) => {
        view.setUint16(central + 12, (hour << 11) | (minute << 5) | (second / 2), true);
        view.setUint16(central + 14, (46 << 9) | (month << 5) | day, true);
      }),
    );

  it("is null when a DOS field has no meaning, and not a time that the calendar moves on", () => {
    expect(dos(12, 31, 23, 59, 58)).toBe("2026-12-31T23:59:58.000Z");
    expect(dos(1, 1, 0, 0, 0)).toBe("2026-01-01T00:00:00.000Z");
    expect([dos(0, 5, 1, 1, 0), dos(13, 5, 1, 1, 0), dos(5, 0, 1, 1, 0), dos(2, 30, 1, 1, 0)]).toEqual([null, null, null, null]);
    expect([dos(5, 5, 24, 1, 0), dos(5, 5, 1, 60, 0), dos(5, 5, 1, 1, 60)]).toEqual([null, null, null]);
  });

  const modified = new Date("2026-11-23T20:15:31.000Z");

  it("is not the time of an extended field that goes past the extra fields", () => {
    // The DOS time of the writer has only even seconds, so the two sources differ
    expect(timeOf(archiveWith(() => undefined, modified))).toBe("2026-11-23T20:15:31.000Z");
    const cut = archiveWith((view, { central }) => view.setUint16(central + CENTRAL + 1 + 2, 6, true), modified);
    expect(timeOf(cut)).toBe("2026-11-23T20:15:30.000Z");
  });

  it("has a DOS time of zero for a year that DOS does not have", () => {
    const fields = (time: string): number[] => {
      const archive = writeZipEntries([{ name: "a", bytes: text("x"), modified: new Date(time) }]);
      return [viewOf(archive).getUint16(10, true), viewOf(archive).getUint16(12, true)];
    };
    expect(fields("1979-12-31T23:59:58Z")).toEqual([0, 0]);
    expect(fields("1980-01-01T00:00:00Z")).toEqual([0, (1 << 5) | 1]);
    expect(fields("2106-01-02T00:00:00Z")).toEqual([0, (126 << 9) | (1 << 5) | 2]);
  });
});

describe("a stream of a stored entry", () => {
  it("gives copies, so a change of a chunk does not change the archive", async () => {
    const archive = archiveWith(() => undefined);
    const before = archive.slice();
    const result = streamZipEntry(archive, "a");
    if (!result.ok) throw new Error(result.error.message);
    for await (const chunk of result.chunks) chunk.fill(0);
    expect(archive).toEqual(before);
  });
});

describe("an archive of 4 GiB", () => {
  const MAX = 0xffffffff;

  /** This function writes entries whose deflated data claims the lengths. The arrays of more than 1 MB are small and only claim their length. */
  function write(...lengths: number[]): () => Uint8Array {
    claimed.lengths = lengths;
    claimed.count = 0;
    vi.stubGlobal(
      "Uint8Array",
      new Proxy(Uint8Array, {
        construct(target, args: [number]) {
          const [length] = args;
          if (typeof length !== "number" || length < 1_000_000) return Reflect.construct(target, args) as object;
          return Object.defineProperties(new target(1000), { length: { value: length }, set: { value: () => undefined } });
        },
      }),
    );
    return () => writeZipEntries(lengths.map((_, index) => ({ name: String(index), bytes: new Uint8Array(0) })));
  }

  it("is refused at the entry that passes the limit, before the writer deflates the next one", () => {
    expect(write(3_000_000_000, 3_000_000_000, 2_000_000)).toThrow(/larger than 4 GiB/);
    expect(claimed.count).toBe(2);
  });

  it("is refused when only the central directory passes the limit", () => {
    const header = LOCAL + 1;
    const directory = CENTRAL + 1;
    // The test stops after the directory check, because the end of the archive is not in the small array
    expect(write(MAX - header)).toThrow(/larger than 4 GiB/);
    expect(write(MAX - header - directory + 1)).toThrow(/larger than 4 GiB/);
    expect(write(MAX - header - directory)).not.toThrow(/larger than 4 GiB/);
  });
});
