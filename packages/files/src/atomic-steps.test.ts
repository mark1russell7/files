/**
 * The laws of the atomic write at each operation of the file system. Mocks of `node:fs` and `node:fs/promises` do the real
 * operation, and they call `watch` before and after it. So a test reads the target between each two operations, gives a fault to
 * one operation, and sets the order of the operations of two writers.
 */

import { seedOf } from "@mark1russell7/rigor-generators";
import fc from "fast-check";
import type * as fsSync from "node:fs";
import type * as fsPromises from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  renameWithRetry,
  renameWithRetrySync,
  retryWhileLocked,
  retryWhileLockedSync,
  writeFileAtomic,
  writeFileAtomicSync,
  type LockRetryOptions,
  type RenameRetryOptions,
  type WriteFileAtomicOptions,
} from "./atomic.ts";

const watch = vi.hoisted(() => ({
  /** This function runs before each operation. A throw is the fault of the operation. */
  before: undefined as ((op: string, path: string) => void) | undefined,
  /** This function runs after each operation that passed. */
  after: undefined as ((op: string, path: string) => void) | undefined,
  /** The async form waits for this promise before each operation. Then the operations run one at a time, in the order of their turns. */
  turn: undefined as ((op: string) => Promise<void>) | undefined,
  last: Promise.resolve() as Promise<unknown>,
  /** The number of the calls that close a file, also the calls that fail. */
  closes: 0,
  /** The number of bytes that the disk takes before `ENOSPC`. */
  room: Number.POSITIVE_INFINITY,
}));

/** This function gives the part of the data that the disk takes, and the error of the rest. */
const taken = vi.hoisted(() => (data: unknown): { readonly part: Uint8Array; readonly full: boolean } => {
  const bytes = typeof data === "string" ? Buffer.from(data) : (data as Uint8Array);
  return { part: bytes.subarray(0, Math.min(bytes.length, watch.room)), full: bytes.length > watch.room };
});

const noSpace = vi.hoisted(() => (): Error => Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC" }));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof fsPromises>();
  const through = async <T>(op: string, path: string, act: () => Promise<T>): Promise<T> => {
    const run = async (): Promise<T> => {
      // As the kernel, a close that fails has closed the file
      if (op === "close") watch.closes += 1;
      const closed = op === "close" ? [await act()] : undefined;
      watch.before?.(op, path);
      const value = closed ? closed[0]! : await act();
      watch.after?.(op, path);
      return value;
    };
    if (!watch.turn) return run();
    await watch.turn(op);
    const result = watch.last.then(run);
    watch.last = result.catch(() => undefined);
    return result;
  };
  return {
    ...actual,
    realpath: (path: string) => through("realpath", path, () => actual.realpath(path)),
    stat: (path: string) => through("stat", path, () => actual.stat(path)),
    rename: (from: string, to: string) => through("rename", to, () => actual.rename(from, to)),
    unlink: (path: string) => through("unlink", path, () => actual.unlink(path)),
    chmod: (path: string, mode: number) => through("chmod", path, () => actual.chmod(path, mode)),
    open: async (path: string, flags: string, mode?: number) => {
      const handle = await through(flags === "r" ? "openFolder" : "create", path, () => actual.open(path, flags, mode));
      const { writeFile, chmod, sync, close } = handle;
      return Object.assign(handle, {
        writeFile: (data: Uint8Array) =>
          through("write", path, async () => {
            const { part, full } = taken(data);
            await writeFile.call(handle, part);
            if (full) throw noSpace();
          }),
        chmod: (bits: number) => through("fchmod", path, () => chmod.call(handle, bits)),
        sync: () => through("fsync", path, () => sync.call(handle)),
        close: () => through("close", path, () => close.call(handle)),
      });
    },
  };
});

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof fsSync>();
  const paths = new Map<number, string>();
  const through = <T>(op: string, path: string, act: () => T): T => {
    if (op === "close") watch.closes += 1;
    const closed = op === "close" ? [act()] : undefined;
    watch.before?.(op, path);
    const value = closed ? closed[0]! : act();
    watch.after?.(op, path);
    return value;
  };
  const pathOf = (fd: number): string => paths.get(fd) ?? "";
  return {
    ...actual,
    realpathSync: Object.assign((path: string) => actual.realpathSync(path), {
      native: (path: string) => through("realpath", path, () => actual.realpathSync.native(path)),
    }),
    statSync: (path: string) => through("stat", path, () => actual.statSync(path)),
    renameSync: (from: string, to: string) => through("rename", to, () => actual.renameSync(from, to)),
    unlinkSync: (path: string) => through("unlink", path, () => actual.unlinkSync(path)),
    chmodSync: (path: string, mode: number) => through("chmod", path, () => actual.chmodSync(path, mode)),
    openSync: (path: string, flags: string, mode?: number) => {
      const fd = through(flags === "r" ? "openFolder" : "create", path, () => actual.openSync(path, flags, mode));
      paths.set(fd, path);
      return fd;
    },
    writeFileSync: (fd: number, data: Uint8Array) =>
      through("write", pathOf(fd), () => {
        const { part, full } = taken(data);
        actual.writeFileSync(fd, part);
        if (full) throw noSpace();
      }),
    fchmodSync: (fd: number, mode: number) => through("fchmod", pathOf(fd), () => actual.fchmodSync(fd, mode)),
    fsyncSync: (fd: number) => through("fsync", pathOf(fd), () => actual.fsyncSync(fd)),
    closeSync: (fd: number) => through("close", pathOf(fd), () => actual.closeSync(fd)),
  };
});

/** The real file system, for the test itself. */
const real = await vi.importActual<typeof fsSync>("node:fs");

type Write = (path: string, data: string | Uint8Array, options?: WriteFileAtomicOptions) => Promise<void>;
type Rename = (from: string, to: string, options?: RenameRetryOptions) => Promise<void>;

/** The two forms. The sync form runs in a promise, so a throw is a rejection. */
const forms: [string, Write, Rename][] = [
  ["the async form", writeFileAtomic, renameWithRetry],
  [
    "the sync form",
    (path, data, options) => Promise.resolve().then(() => writeFileAtomicSync(path, data, options)),
    (from, to, options) => Promise.resolve().then(() => renameWithRetrySync(from, to, options)),
  ],
];

const IS_WINDOWS = process.platform === "win32";

/** A Node.js error with a code. */
const coded = (code: string): Error => Object.assign(new Error(`${code}: fault`), { code });

let folder: string;

/** This function removes each hook, so the test itself has the real operations. */
function unwatch(): void {
  Object.assign(watch, { before: undefined, after: undefined, turn: undefined, room: Number.POSITIVE_INFINITY });
}

beforeEach(() => {
  folder = real.realpathSync.native(real.mkdtempSync(join(tmpdir(), "files-atomic-steps-")));
});
afterEach(() => {
  unwatch();
  real.rmSync(folder, { recursive: true, force: true });
});

/** This function gives the bytes of a file, or null when the file does not exist. */
function bytesOf(path: string): Buffer | null {
  try {
    return real.readFileSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

/** This function tells if two contents are the same. Null is a file that does not exist. */
const same = (one: Uint8Array | null, two: Uint8Array | null): boolean => (one === null || two === null ? one === two : Buffer.compare(one, two) === 0);

describe.each(forms)("%s: the order of the operations", (_name, write) => {
  it.skipIf(IS_WINDOWS)("flushes the new file before the rename, and the folder after it", async () => {
    const path = join(folder, "data.txt");
    const ops: string[] = [];
    watch.before = (op, at) => ops.push(`${op} ${at === path ? "target" : at === folder ? "folder" : "temporary"}`);
    await write(path, "data");
    expect(ops).toEqual([
      "realpath target",
      "stat target",
      "create temporary",
      "write temporary",
      "fsync temporary",
      "close temporary",
      "rename target",
      "openFolder folder",
      "fsync folder",
      "close folder",
    ]);
  });
});

describe.each(forms)("%s: a full disk", (_name, write) => {
  it("keeps the old file and removes the part that the disk took", async () => {
    const path = join(folder, "data.txt");
    real.writeFileSync(path, "the old text");
    const parts: string[] = [];
    watch.room = 5;
    watch.before = (op, at) => {
      if (op === "unlink") parts.push(real.readFileSync(at, "utf8"));
    };
    await expect(write(path, "the new text")).rejects.toMatchObject({ code: "ENOSPC" });
    expect(parts).toEqual(["the n"]);
    expect(real.readFileSync(path, "utf8")).toBe("the old text");
    expect(real.readdirSync(folder)).toEqual(["data.txt"]);
  });

  it.each(["ENOSPC", "EIO", "EDQUOT"])("does not rename a file whose flush gave %s", async (code) => {
    const path = join(folder, "data.txt");
    real.writeFileSync(path, "the old text");
    const ops: string[] = [];
    watch.before = (op) => {
      ops.push(op);
      if (op === "fsync") throw coded(code);
    };
    await expect(write(path, "the new text")).rejects.toMatchObject({ code });
    expect(ops).not.toContain("rename");
    expect(real.readFileSync(path, "utf8")).toBe("the old text");
    expect(real.readdirSync(folder)).toEqual(["data.txt"]);
  });
});

describe.each(forms)("%s: a close that fails", (_name, write) => {
  it("closes the file one time only, and keeps the old file", async () => {
    const path = join(folder, "data.txt");
    real.writeFileSync(path, "the old text");
    watch.closes = 0;
    watch.before = (op) => {
      if (op === "close") throw coded("EIO");
    };
    await expect(write(path, "the new text")).rejects.toMatchObject({ code: "EIO" });
    expect(watch.closes).toBe(1);
    expect(real.readFileSync(path, "utf8")).toBe("the old text");
    expect(real.readdirSync(folder)).toEqual(["data.txt"]);
  });
});

describe.each(forms)("%s: a target that is a link", (_name, write) => {
  it.skipIf(IS_WINDOWS)("writes the temporary file in the folder of the real target, not in the folder of the link", async () => {
    real.mkdirSync(join(folder, "real"));
    real.writeFileSync(join(folder, "real", "data.txt"), "old");
    real.symlinkSync(join("real", "data.txt"), join(folder, "link.txt"));
    const created: string[] = [];
    watch.before = (op, at) => {
      if (op === "create") created.push(dirname(at));
    };
    await write(join(folder, "link.txt"), "new");
    expect(created).toEqual([join(folder, "real")]);
    expect(real.readFileSync(join(folder, "real", "data.txt"), "utf8")).toBe("new");
    expect(real.lstatSync(join(folder, "link.txt")).isSymbolicLink()).toBe(true);
  });

  it.skipIf(IS_WINDOWS)("replaces a link with no target by the new file", async () => {
    real.symlinkSync("missing.txt", join(folder, "link.txt"));
    await write(join(folder, "link.txt"), "new");
    expect(real.lstatSync(join(folder, "link.txt")).isFile()).toBe(true);
    expect(real.readFileSync(join(folder, "link.txt"), "utf8")).toBe("new");
    expect(real.readdirSync(folder)).toEqual(["link.txt"]);
  });

  it.skipIf(IS_WINDOWS)("throws ELOOP for a link to itself, and writes nothing", async () => {
    real.symlinkSync("link.txt", join(folder, "link.txt"));
    await expect(write(join(folder, "link.txt"), "new")).rejects.toMatchObject({ code: "ELOOP" });
    expect(real.readdirSync(folder)).toEqual(["link.txt"]);
  });
});

describe.each(forms)("%s: the rename alone", (_name, _write, rename) => {
  let from: string;
  let to: string;
  let calls: number;
  beforeEach(() => {
    [from, to, calls] = [join(folder, "next.txt"), join(folder, "data.txt"), 0];
    real.writeFileSync(from, "new");
    real.writeFileSync(to, "old");
  });

  /** This function makes the first `times` renames fail with `code`. */
  const failing = (times: number, code: string): void => {
    watch.before = (op) => {
      if (op !== "rename") return;
      calls += 1;
      if (calls <= times) throw coded(code);
    };
  };

  it.each(["EPERM", "EACCES", "EBUSY"])("replaces the target after one %s", async (code) => {
    failing(1, code);
    await rename(from, to, { renameRetryMs: 1000 });
    expect(calls).toBe(2);
    expect(real.readFileSync(to, "utf8")).toBe("new");
    expect(real.readdirSync(folder)).toEqual(["data.txt"]);
  });

  it("throws the last error when each rename fails, and keeps the two files", async () => {
    failing(Number.POSITIVE_INFINITY, "EPERM");
    await expect(rename(from, to, { renameRetryMs: 50 })).rejects.toMatchObject({ code: "EPERM" });
    expect(calls).toBeGreaterThan(1);
    expect([real.readFileSync(from, "utf8"), real.readFileSync(to, "utf8")]).toEqual(["new", "old"]);
  });

  it("throws another error at the first try", async () => {
    failing(1, "EXDEV");
    await expect(rename(from, to, { renameRetryMs: 1000 })).rejects.toMatchObject({ code: "EXDEV" });
    expect(calls).toBe(1);
  });

  it("has no retry by default on a platform that is not Windows", async () => {
    failing(1, "EPERM");
    if (IS_WINDOWS) await rename(from, to);
    else await expect(rename(from, to)).rejects.toMatchObject({ code: "EPERM" });
    expect(calls).toBe(IS_WINDOWS ? 2 : 1);
  });
});

describe.each(forms)("%s: a lock at each step", (_name, write) => {
  /** The steps that name a path. `unlink` is the removal of the temporary file after a failed flush. */
  const steps = ["realpath", "stat", "create", "rename", "unlink"] as const;

  /** This function locks the step `locked` for its first `times` calls. It counts the calls of the step. */
  const lock = (locked: string, times: number): { calls: number } => {
    const count = { calls: 0 };
    watch.before = (op) => {
      if (locked === "unlink" && op === "fsync") throw coded("EIO");
      if (op !== locked) return;
      count.calls += 1;
      if (count.calls <= times) throw coded("EBUSY");
    };
    return count;
  };

  it.each(steps)("tries %s again until the lock goes, and leaves no temporary file", async (step) => {
    const path = join(folder, "data.txt");
    real.writeFileSync(path, "old");
    const count = lock(step, 2);
    const done = write(path, "new", { renameRetryMs: 5000 });
    if (step === "unlink") await expect(done).rejects.toMatchObject({ code: "EIO" });
    else await done;
    expect(count.calls).toBe(3);
    expect(real.readFileSync(path, "utf8")).toBe(step === "unlink" ? "old" : "new");
    expect(real.readdirSync(folder)).toEqual(["data.txt"]);
  });

  it("shares one time between the steps", async () => {
    const path = join(folder, "data.txt");
    real.writeFileSync(path, "old");
    let now = 1000;
    const clock = vi.spyOn(performance, "now").mockImplementation(() => now);
    const calls = { rename: 0, unlink: 0 };
    try {
      watch.before = (op) => {
        if (op !== "rename" && op !== "unlink") return;
        calls[op] += 1;
        // Each try of a locked step takes 60 ms of the clock
        now += 60;
        throw coded("EBUSY");
      };
      await expect(write(path, "new", { renameRetryMs: 200 })).rejects.toMatchObject({ code: "EBUSY" });
    } finally {
      clock.mockRestore();
    }
    // The rename takes the time, so the removal gets one try
    expect(calls.rename).toBeGreaterThan(1);
    expect(calls.rename).toBeLessThanOrEqual(4);
    expect(calls.unlink).toBe(1);
  });
});

/** The two forms of the retry of each operation. */
const retries: [string, <T>(operation: () => T, options?: LockRetryOptions) => Promise<T>][] = [
  ["retryWhileLocked", (operation, options) => retryWhileLocked(operation, options)],
  ["retryWhileLockedSync", (operation, options) => Promise.resolve().then(() => retryWhileLockedSync(operation, options))],
];

describe.each(retries)("%s", (_name, retry) => {
  it.each(["EPERM", "EACCES", "EBUSY"])("calls the operation again after %s, and gives its value", async (code) => {
    let calls = 0;
    const value = await retry(
      () => {
        calls += 1;
        if (calls <= 2) throw coded(code);
        return `call ${calls}`;
      },
      { retryMs: 5000 },
    );
    expect(value).toBe("call 3");
  });

  it("throws the last error after the time, and each other error at once", async () => {
    let calls = 0;
    const fails = (code: string) => (): never => {
      calls += 1;
      throw Object.assign(coded(code), { call: calls });
    };
    await expect(retry(fails("EBUSY"), { retryMs: 50 })).rejects.toSatisfy((error: { call: number }) => error.call === calls && calls > 1);
    calls = 0;
    await expect(retry(fails("ENOENT"), { retryMs: 5000 })).rejects.toMatchObject({ code: "ENOENT", call: 1 });
    await expect(retry(() => Promise.reject(new Error("no code")), { retryMs: 5000 })).rejects.toThrow("no code");
  });

  it("calls the operation one time by default on a platform that is not Windows", async () => {
    let calls = 0;
    const once = retry(() => {
      calls += 1;
      if (calls === 1) throw coded("EPERM");
      return calls;
    });
    if (IS_WINDOWS) expect(await once).toBe(2);
    else await expect(once).rejects.toMatchObject({ code: "EPERM" });
    expect(calls).toBe(IS_WINDOWS ? 2 : 1);
  });
});

it("retryWhileLocked waits for the promise of the operation", async () => {
  let calls = 0;
  const value = await retryWhileLocked(
    async () => {
      await Promise.resolve();
      calls += 1;
      if (calls === 1) throw coded("EBUSY");
      return calls;
    },
    { retryMs: 5000 },
  );
  expect(value).toBe(2);
});

/** The contents of a file: short bytes, so a part of one content is often not a part of another one. */
const content = fc.uint8Array({ maxLength: 24 });

/** One write of a sequence, with the fault of one operation. */
const oneWrite = fc.record({
  data: content,
  mode: fc.option(fc.constantFrom(0o600, 0o640, 0o644), { nil: undefined }),
  fsync: fc.boolean(),
  /** The operation at this index fails. Most writes have fewer than ten operations, so some faults do not occur. */
  fault: fc.option(fc.record({ at: fc.nat(10), code: fc.constantFrom("EPERM", "EACCES", "EBUSY", "EIO", "ENOSPC") }), { nil: undefined }),
  room: fc.option(fc.nat(24), { nil: undefined }),
});

describe.each(forms)("%s: a reader between each two operations", (_name, write) => {
  it("sees the old bytes or the new bytes, and never a part", async () => {
    let changed = 0;
    let refused = 0;
    await fc.assert(
      fc.asyncProperty(fc.option(content), fc.array(oneWrite, { minLength: 1, maxLength: 4 }), fc.boolean(), async (first, writes, linked) => {
        const root = real.mkdtempSync(join(folder, "run-"));
        const target = join(root, "data.bin");
        // A link needs a target, and Windows needs a permission for it
        const path = linked && first !== null && !IS_WINDOWS ? join(folder, `${basename(root)}.link`) : target;
        if (first !== null) real.writeFileSync(target, first);
        if (path !== target) real.symlinkSync(target, path);
        let old: Uint8Array | null = first;
        for (const { data, mode, fsync, fault, room } of writes) {
          let index = 0;
          let renamed = false;
          let stays = false;
          watch.room = room ?? Number.POSITIVE_INFINITY;
          watch.before = (op) => {
            // The reader: before each operation, the target is the old file until the rename, and the new file after it
            expect(same(bytesOf(path), renamed ? data : old), `the target before ${op}`).toBe(true);
            if (index++ !== fault?.at) return;
            if (op === "unlink" && fault.code !== "EPERM") stays = true;
            throw coded(fault.code);
          };
          watch.after = (op) => {
            if (op === "rename") renamed = true;
            expect(same(bytesOf(path), renamed ? data : old), `the target after ${op}`).toBe(true);
          };
          const failed = await write(path, data, { mode, fsync, renameRetryMs: 0 }).then(
            () => false,
            () => true,
          );
          unwatch();
          if (!failed) expect(renamed).toBe(true);
          expect(same(bytesOf(path), renamed ? data : old)).toBe(true);
          // A temporary file stays only when its removal failed
          expect(real.readdirSync(root).filter((name) => name !== "data.bin")).toHaveLength(stays ? 1 : 0);
          for (const name of real.readdirSync(root)) if (name !== "data.bin") real.rmSync(join(root, name));
          if (renamed) old = data;
          if (failed) refused += 1;
          else changed += 1;
        }
      }),
      { numRuns: 200, seed: seedOf("sees the old bytes or the new bytes") },
    );
    // The runs have the two results, so the law is not about an empty case
    expect(Math.min(changed, refused)).toBeGreaterThan(20);
  }, 60_000);
});

describe("two writers of one file", () => {
  it("give the whole file of one of them in each order of their operations", async () => {
    const winners = new Set<number>();
    await fc.assert(
      fc.asyncProperty(fc.scheduler(), content, content, content, async (scheduler, first, one, two) => {
        const root = real.mkdtempSync(join(folder, "run-"));
        const path = join(root, "data.bin");
        real.writeFileSync(path, first);
        const versions = [first, one, two];
        watch.turn = async (op) => void (await scheduler.schedule(Promise.resolve(), op));
        const renames: string[] = [];
        watch.after = (op) => {
          expect(versions.some((version) => same(bytesOf(path), version)), `the target after ${op}`).toBe(true);
          if (op === "rename") renames.push(bytesOf(path)!.toString("hex"));
        };
        await scheduler.waitFor(Promise.all([one, two].map((data) => writeFileAtomic(path, data))));
        unwatch();
        // The last rename gives the final file
        expect(bytesOf(path)!.toString("hex")).toBe(renames.at(-1));
        expect(renames.toSorted()).toEqual([one, two].map((data) => Buffer.from(data).toString("hex")).toSorted());
        expect(real.readdirSync(root)).toEqual(["data.bin"]);
        if (!same(one, two)) winners.add(same(bytesOf(path), one) ? 0 : 1);
      }),
      { numRuns: 100, seed: seedOf("give the whole file of one of them in each order of their operations") },
    );
    expect(winners.size).toBe(2);
  }, 60_000);
});
