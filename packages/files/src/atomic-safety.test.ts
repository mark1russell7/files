/**
 * The targets and the files that an atomic write must not change in silence: hard links, files that are not normal files, the special
 * bits of a file of another owner, the open files of the process, and the temporary files of stopped processes.
 */

import { spawnSync } from "node:child_process";
import {
  chmodSync,
  createReadStream,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
  type Stats,
} from "node:fs";
import type * as fsSync from "node:fs";
import type * as fsPromises from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { Readable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  isAtomicTempName,
  removeStaleTemps,
  removeStaleTempsSync,
  renameWithRetry,
  retryWhileLocked,
  writeFileAtomic,
  writeFileAtomicSync,
  type StaleTempsOptions,
  type WriteFileAtomicOptions,
} from "./atomic.ts";

/** The change of the owner and the group that `stat` gives for the target. Only the administrator can make a file of another user. */
const owner = vi.hoisted(() => ({ uid: 0, gid: 0 }));
const moved = vi.hoisted(() => <T extends Stats>(state: T): T => Object.assign(state, { uid: state.uid + owner.uid, gid: state.gid + owner.gid }));

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof fsSync>();
  return { ...actual, statSync: (path: string) => moved(actual.statSync(path)) };
});
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof fsPromises>();
  return { ...actual, stat: async (path: string) => moved(await actual.stat(path)) };
});

type Write = (path: string, data: string | Uint8Array, options?: WriteFileAtomicOptions) => Promise<void>;

/** The two forms. The sync form runs in a promise, so a throw is a rejection. */
const forms: [string, Write][] = [
  ["writeFileAtomic", writeFileAtomic],
  ["writeFileAtomicSync", (path, data, options) => Promise.resolve().then(() => writeFileAtomicSync(path, data, options))],
];

const IS_WINDOWS = process.platform === "win32";

let folder: string;
beforeEach(() => {
  folder = realpathSync.native(mkdtempSync(join(tmpdir(), "files-atomic-safety-")));
});
afterEach(() => {
  Object.assign(owner, { uid: 0, gid: 0 });
  rmSync(folder, { recursive: true, force: true });
});

describe.each(forms)("%s and its target", (_name, write) => {
  it("makes a new file, so another hard link keeps the old bytes", async () => {
    const [path, link] = [join(folder, "data.txt"), join(folder, "link.txt")];
    writeFileSync(path, "old");
    linkSync(path, link);
    await write(path, "new");
    expect([readFileSync(path, "utf8"), readFileSync(link, "utf8")]).toEqual(["new", "old"]);
  });

  it.skipIf(IS_WINDOWS)("refuses a FIFO and a device, also through a link and with a mode", async () => {
    const fifo = join(folder, "pipe");
    expect(spawnSync("mkfifo", [fifo]).status).toBe(0);
    symlinkSync(fifo, join(folder, "link"));
    for (const path of [fifo, join(folder, "link")]) {
      await expect(write(path, "data")).rejects.toMatchObject({ code: "ENOTSUP", path: fifo });
      await expect(write(path, "data", { mode: 0o600 })).rejects.toMatchObject({ code: "ENOTSUP" });
    }
    await expect(write("/dev/null", "data")).rejects.toMatchObject({ code: "ENOTSUP" });
    expect(lstatSync(fifo).isFIFO()).toBe(true);
    expect(readdirSync(folder)).toEqual(["link", "pipe"]);
  });

  it("refuses a path with a separator at its end, as fs.writeFile does", async () => {
    for (const end of new Set(["/", sep])) {
      await expect(write(`${join(folder, "data")}${end}`, "data")).rejects.toMatchObject({ code: "EISDIR", syscall: "open" });
    }
    expect(readdirSync(folder)).toEqual([]);
  });

  it("refuses a retry time that is not a number of 0 or more", async () => {
    for (const renameRetryMs of [Number.NaN, -1]) await expect(write(join(folder, "data"), "data", { renameRetryMs })).rejects.toThrow(RangeError);
    expect(readdirSync(folder)).toEqual([]);
  });
});

describe.skipIf(IS_WINDOWS).each(forms)("%s and the mode of the file", (_name, write) => {
  const modeOf = (path: string): number => lstatSync(path).mode & 0o7777;

  it.each([
    ["keeps", "the same owner", { uid: 0, gid: 0 }, 0o6755],
    ["clears", "another owner", { uid: 1, gid: 0 }, 0o755],
    ["clears", "another group", { uid: 0, gid: 1 }, 0o755],
  ])("%s the setuid and the setgid bit for %s", async (_verb, _who, change, mode) => {
    const path = join(folder, "tool");
    writeFileSync(path, "old");
    chmodSync(path, 0o6755);
    Object.assign(owner, change);
    await write(path, "new");
    expect(modeOf(path)).toBe(mode);
    // The mode of the caller has the last word
    await write(path, "new", { mode: 0o4755 });
    expect(modeOf(path)).toBe(0o4755);
  });

  it("gives a new file 0o666 less the umask", () => {
    // The umask is of the process, so the write runs in its own process
    const code = `process.umask(0o027); const { writeFileAtomic, writeFileAtomicSync } = await import(process.argv[1]);
      await writeFileAtomic("async.txt", "x"); writeFileAtomicSync("sync.txt", "x");`;
    const types = process.features.typescript ? [] : ["--experimental-strip-types"];
    const run = spawnSync(process.execPath, [...types, "--input-type=module", "-e", code, new URL("./atomic.ts", import.meta.url).href], { cwd: folder, encoding: "utf8" });
    expect(run.status, run.stderr).toBe(0);
    expect(readdirSync(folder).map((name) => [name, modeOf(join(folder, name))])).toEqual([["async.txt", 0o640], ["sync.txt", 0o640]]);
  });
});

describe.skipIf(process.platform !== "linux").each(forms)("%s and the open files of the process", (_name, write) => {
  it("leaves no file open after a write that failed, or that passed", async () => {
    const open = (): number => readdirSync("/proc/self/fd").length;
    mkdirSync(join(folder, "taken"));
    await write(join(folder, "first.txt"), "data");
    const before = open();
    for (let i = 0; i < 20; i++) {
      await write(join(folder, "data.txt"), "data");
      await expect(write(join(folder, "data.txt"), 42 as unknown as string)).rejects.toThrow();
      await expect(write(join(folder, "taken"), "data")).rejects.toThrow();
    }
    expect(open()).toBe(before);
  });
});

describe("a write with a signal", () => {
  const path = (): string => join(folder, "data.txt");
  beforeEach(() => writeFileSync(path(), "old"));
  afterEach(() => {
    expect(readFileSync(path(), "utf8")).toBe("old");
    expect(readdirSync(folder).filter((name) => name !== "source.txt")).toEqual(["data.txt"]);
  });

  it("does not start after an abort, and stops the stream that it got", async () => {
    const reason = new Error("stop");
    const source = Readable.from([Buffer.from("new")]);
    await expect(writeFileAtomic(path(), source, { signal: AbortSignal.abort(reason) })).rejects.toBe(reason);
    expect(source.destroyed).toBe(true);
    await expect(writeFileAtomic(path(), "new", { signal: AbortSignal.abort(reason) })).rejects.toBe(reason);
  });

  it("stops during a stream that gives no more data, and removes the temporary file", async () => {
    const stop = new AbortController();
    const reason = new Error("stop");
    const stalled = new Readable({ read: () => undefined });
    stalled.push(Buffer.from("part"));
    stalled.once("data", () => setTimeout(() => stop.abort(reason), 5));
    await expect(writeFileAtomic(path(), stalled, { signal: stop.signal })).rejects.toBe(reason);
    expect(stalled.destroyed).toBe(true);
  });

  it("stops between two chunks of another iterable", async () => {
    const stop = new AbortController();
    const reason = new Error("stop");
    let chunks = 0;
    const source = (async function* (): AsyncGenerator<Uint8Array> {
      for (;;) {
        if (++chunks === 3) stop.abort(reason);
        yield Buffer.from("part");
      }
    })();
    await expect(writeFileAtomic(path(), source, { signal: stop.signal })).rejects.toBe(reason);
    expect(chunks).toBeLessThan(6);
  });

  it("stops the wait of a retry with the reason of the signal", async () => {
    const reason = new Error("stop");
    const stop = new AbortController();
    const locked = (): never => {
      setTimeout(() => stop.abort(reason), 1);
      throw Object.assign(new Error("EBUSY"), { code: "EBUSY" });
    };
    await expect(retryWhileLocked(locked, { retryMs: 60_000, signal: stop.signal })).rejects.toBe(reason);
    await expect(renameWithRetry(path(), `${path()}.next`, { signal: stop.signal })).rejects.toBe(reason);
  });

  it("closes a read stream when a step before the write fails", async () => {
    writeFileSync(join(folder, "source.txt"), "new");
    const source = createReadStream(join(folder, "source.txt"));
    await expect(writeFileAtomic(join(folder, "missing", "data.txt"), source)).rejects.toMatchObject({ code: "ENOENT" });
    expect(source.destroyed).toBe(true);
  });
});

it("writeFileAtomic with a signal that does not abort writes the file, and the signal has no listener after it", async () => {
  const { signal } = new AbortController();
  const remove = vi.spyOn(signal, "removeEventListener");
  await writeFileAtomic(join(folder, "data.txt"), Readable.from([Buffer.from("new")]), { signal });
  expect(readFileSync(join(folder, "data.txt"), "utf8")).toBe("new");
  expect(remove).toHaveBeenCalledWith("abort", expect.any(Function));
});

describe("a function that gives a promise", () => {
  it.each<[string, () => Promise<unknown>]>([
    ["renameWithRetry", () => renameWithRetry("a", "b", { renameRetryMs: Number.NaN })],
    ["retryWhileLocked", () => retryWhileLocked(() => 1, { retryMs: Number.NaN })],
  ])("%s rejects it for a wrong time, and does not throw", async (_name, call) => {
    await expect(call()).rejects.toThrow(RangeError);
  });
});

describe("removeStaleTemps with a signal", () => {
  it("removes no more files after an abort", async () => {
    const names = Array.from({ length: 50 }, (_, index) => `.data.${String(index).padStart(16, "0")}.tmp`);
    for (const name of names) {
      writeFileSync(join(folder, name), "x");
      utimesSync(join(folder, name), new Date(0), new Date(0));
    }
    const reason = new Error("stop");
    await expect(removeStaleTemps(folder, { olderThanMs: 1, signal: AbortSignal.abort(reason) })).rejects.toBe(reason);
    expect(readdirSync(folder)).toHaveLength(50);
    const stop = new AbortController();
    const removed = removeStaleTemps(folder, { olderThanMs: 1, signal: stop.signal });
    stop.abort(reason);
    await expect(removed).rejects.toBe(reason);
    expect(readdirSync(folder)).toHaveLength(50);
  });
});

/** The two forms of the removal of old temporary files. */
const removals: [string, (folder: string, options: StaleTempsOptions) => Promise<string[]>][] = [
  ["removeStaleTemps", removeStaleTemps],
  ["removeStaleTempsSync", (path, options) => Promise.resolve().then(() => removeStaleTempsSync(path, options))],
];

describe.each(removals)("%s", (_name, remove) => {
  it("removes each old temporary file of a write, and nothing else", async () => {
    const names: string[] = [];
    // The write itself gives the names, so the two sides cannot differ
    for (const name of ["data.json", `${"ö😀".repeat(30)}.txt`.slice(0, 60), "a\nb"]) {
      if (IS_WINDOWS && name.includes("\n")) continue;
      const fails = (async function* (): AsyncGenerator<Uint8Array> {
        names.push(...readdirSync(folder));
        yield Buffer.from("x");
        throw new Error("stop");
      })();
      await expect(writeFileAtomic(join(folder, name), fails)).rejects.toThrow("stop");
    }
    expect(names.length).toBe(IS_WINDOWS ? 2 : 3);
    expect(names.every(isAtomicTempName)).toBe(true);

    const fresh = ".new.0123456789abcdef.tmp";
    const others = ["data.json", "data.0123456789abcdef.tmp", ".data.0123456789abcde.tmp", ".data.0123456789ABCDEF.tmp", ".data.0123456789abcdef.tmp~", ".0123456789abcdef.tmp", `.${"n".repeat(33)}.0123456789abcdef.tmp`];
    for (const name of [...names, ...others, fresh]) writeFileSync(join(folder, name), "x");
    mkdirSync(join(folder, ".folder.0123456789abcdef.tmp"));
    const old = new Date(Date.now() - 3_600_000);
    for (const name of readdirSync(folder)) if (name !== fresh) utimesSync(join(folder, name), old, old);

    expect((await remove(folder, { olderThanMs: 7_200_000 }))).toEqual([]);
    expect((await remove(folder, { olderThanMs: 60_000 })).toSorted()).toEqual(names.map((name) => join(folder, name)).toSorted());
    expect(readdirSync(folder).toSorted()).toEqual([...others, fresh, ".folder.0123456789abcdef.tmp"].toSorted());
  });

  it("gives an empty list for a folder that does not exist, and refuses a wrong time", async () => {
    expect(await remove(join(folder, "missing"), { olderThanMs: 0 })).toEqual([]);
    for (const olderThanMs of [Number.NaN, -1, undefined as unknown as number]) await expect(remove(folder, { olderThanMs })).rejects.toThrow(RangeError);
  });

  it.skipIf(IS_WINDOWS || process.getuid?.() === 0)("keeps a file that the user cannot remove", async () => {
    const closed = join(folder, "closed");
    mkdirSync(closed);
    const temp = join(closed, ".data.0123456789abcdef.tmp");
    writeFileSync(temp, "x");
    utimesSync(temp, new Date(0), new Date(0));
    chmodSync(closed, 0o500);
    try {
      expect(await remove(closed, { olderThanMs: 1 })).toEqual([]);
      expect(statSync(temp).size).toBe(1);
    } finally {
      chmodSync(closed, 0o700);
    }
  });
});
