/**
 * The atomic write of a file.
 *
 * `writeFileAtomic()` writes the data to a new temporary file in the folder of the target. Then it
 * renames the temporary file over the target. Thus a reader sees the old file or the whole new
 * file, also after a crash. `writeFileAtomicSync()` does the same steps without a promise.
 *
 * `renameWithRetry()` and `renameWithRetrySync()` are the last step alone, for a caller that has the new file already.
 * `retryWhileLocked()` and `retryWhileLockedSync()` give the same retry to each other operation, for example a delete.
 */

import { randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  fchmodSync,
  fsyncSync,
  openSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { chmod, open, realpath, rename, stat, unlink, type FileHandle } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { perform, runAsync, runSync } from "./steps.ts";
import { isStream, WaitingStreams } from "./waiting-streams.ts";

/** The options of `retryWhileLocked()` and `retryWhileLockedSync()`. */
export interface LockRetryOptions {
  /**
   * The time in milliseconds to try the operation again after `EPERM`, `EACCES` or `EBUSY`. The default
   * is 2000 on Windows and 0 on the other platforms.
   */
  retryMs?: number | undefined;
}

/** The options of `renameWithRetry()` and `renameWithRetrySync()`. */
export interface RenameRetryOptions {
  /**
   * The time in milliseconds to try a step again after `EPERM`, `EACCES` or `EBUSY`. The default
   * is 2000 on Windows and 0 on the other platforms. All the steps of one write share this time.
   */
  renameRetryMs?: number | undefined;
}

/** The options of `writeFileAtomic()` and `writeFileAtomicSync()`. */
export interface WriteFileAtomicOptions extends RenameRetryOptions {
  /** The encoding of a string `data`. The default is `utf8`. */
  encoding?: BufferEncoding | undefined;
  /**
   * The permissions of the file. Without it, the file keeps the permissions of the target. A new
   * file gets `0o666` less the umask.
   */
  mode?: number | undefined;
  /** With `false`, the function does not flush the file and its folder to the disk. The default is `true`. */
  fsync?: boolean | undefined;
  /**
   * The function that gives the name of the temporary file. It gets the absolute path of the target,
   * after the function follows a symlink.
   *
   * The temporary file is in the folder of the target, so a name with `/` or `\` is an error. The
   * default name is `.<name>.<16 hex digits>.tmp`, where `<name>` is the first 32 characters of the
   * name of the target.
   */
  tempName?: ((target: string) => string) | undefined;
}

/** On Windows, an antivirus or an indexer that holds the target open gives these errors for a short time. */
const LOCKED = new Set(["EPERM", "EACCES", "EBUSY"]);

/** A file system that cannot flush a folder gives these errors. The write is complete without the flush. */
const NO_FOLDER_SYNC = new Set(["EINVAL", "ENOTSUP", "EISDIR", "EBADF", "EPERM", "EACCES"]);

/** The permission bits that let the group and the others read a file. */
const OTHERS_READ = 0o044;

/** A file that the steps open: a `FileHandle` for the async form, a file descriptor for the sync form. */
type Handle = FileHandle | number;

/** One operation of the file system that the steps of a write need. */
type FileOp =
  | { readonly op: "realpath"; readonly path: string }
  | { readonly op: "mode"; readonly path: string }
  | { readonly op: "create"; readonly path: string; readonly mode: number }
  | { readonly op: "openFolder"; readonly path: string }
  | { readonly op: "write"; readonly handle: Handle; readonly data: string | Uint8Array | AsyncIterable<Uint8Array>; readonly encoding: BufferEncoding }
  | { readonly op: "fchmod"; readonly handle: Handle; readonly mode: number }
  | { readonly op: "fsync"; readonly handle: Handle }
  | { readonly op: "close"; readonly handle: Handle }
  | { readonly op: "rename"; readonly from: string; readonly to: string }
  | { readonly op: "remove"; readonly path: string }
  | { readonly op: "call"; readonly call: () => unknown }
  | { readonly op: "sleep"; readonly ms: number };

/** The steps of a write. Each step yields one operation, and the runner gives back its result. */
type Steps<T> = Generator<FileOp, T, unknown>;

/** The default of `renameRetryMs` and of `retryMs` on Windows. A scan of a new file can lock it for a short time. */
export const WINDOWS_RENAME_RETRY_MS = 2000;

/** True on Windows. The function reads the platform at each call, so a test can change it. */
function isWindows(): boolean {
  return process.platform === "win32";
}

/** The code of a Node.js error, or an empty string. */
function codeOf(error: unknown): string {
  return (error as NodeJS.ErrnoException | undefined)?.code ?? "";
}

/** True for the error of a path that does not exist. */
function isMissing(error: unknown): boolean {
  const code = codeOf(error);
  return code === "ENOENT" || code === "ENOTDIR";
}

/** The time that the steps of one call have for their retries. Each step takes its part, so all the steps together have one limit. */
interface Budget {
  left: number;
}

/** The time of one call: the option of the caller, or the default of the platform. */
function budgetOf(ms: number | undefined): Budget {
  return { left: ms ?? (isWindows() ? WINDOWS_RENAME_RETRY_MS : 0) };
}

/**
 * One operation, tried again with a longer wait each time while it is locked and the budget has time. A random part of
 * each wait keeps two writers of one target out of step.
 */
function* retrySteps<T>(request: FileOp, budget: Budget): Steps<T> {
  const deadline = Date.now() + budget.left;
  let waited = false;
  try {
    for (let step = 10; ; step = Math.min(step * 2, 100)) {
      try {
        return yield* perform<FileOp, T>(request);
      } catch (error) {
        const delay = Math.round(step * (0.5 + Math.random()));
        if (!LOCKED.has(codeOf(error)) || Date.now() + delay > deadline) throw error;
        waited = true;
        yield { op: "sleep", ms: delay };
      }
    }
  } finally {
    // An operation with no wait takes no time from the budget, also when the disk is slow
    if (waited) budget.left = Math.max(0, deadline - Date.now());
  }
}

/** The absolute path of the file to replace. The function follows a symlink, so the link stays a link. */
function* targetOf(path: string, budget: Budget): Steps<string> {
  const absolute = resolve(path);
  try {
    return yield* retrySteps<string>({ op: "realpath", path: absolute }, budget);
  } catch (error) {
    if (isMissing(error)) return absolute;
    throw error;
  }
}

/** The permission bits of the target, or undefined when the target does not exist. */
function* modeOf(target: string, budget: Budget): Steps<number | undefined> {
  try {
    return yield* retrySteps<number>({ op: "mode", path: target }, budget);
  } catch (error) {
    if (isMissing(error)) return undefined;
    throw error;
  }
}

/** The `ERR_INVALID_ARG_VALUE` error of a name of a temporary file that is not in the folder of the target. */
function badTempName(name: unknown): TypeError {
  const error = new TypeError(
    `The option tempName gave ${JSON.stringify(name)}. Give the name of a new file in the folder of the target, without "/" or "\\".`,
  );
  return Object.assign(error, { code: "ERR_INVALID_ARG_VALUE" });
}

/**
 * A new path next to the target. The default name starts with a dot and ends in `.tmp`. Thus a
 * reader that looks for the extension of the target does not see it. The name keeps 32 characters
 * of the target, so it does not become too long.
 */
function tempPathOf(target: string, tempName: WriteFileAtomicOptions["tempName"]): string {
  const own = basename(target);
  if (!tempName) return join(dirname(target), `.${[...own].slice(0, 32).join("")}.${randomBytes(8).toString("hex")}.tmp`);
  const name: unknown = tempName(target);
  if (typeof name !== "string" || name === "" || name === "." || name === ".." || name === own || /[\\/]/.test(name)) {
    throw badTempName(name);
  }
  return join(dirname(target), name);
}

/**
 * The permissions of the new temporary file. When the final file hides its data from the group and
 * the others, the temporary file gets `0o600` from the start. Then no other user can read it.
 */
function createModeOf(mode: number | undefined): number {
  if (mode === undefined) return 0o666;
  return (mode & OTHERS_READ) === 0 ? 0o600 : mode;
}

/** The removal of the temporary file after a failure. A file that stays is less important than the error of the write, which the caller gets. */
function* removeTemp(temp: string, budget: Budget): Steps<void> {
  try {
    yield* retrySteps({ op: "remove", path: temp }, budget);
  } catch {
    // The temporary file stays
  }
}

/** The flush of the folder, so that the rename is on the disk. Windows cannot open a folder for it. */
function* syncFolder(folder: string): Steps<void> {
  if (isWindows()) return;
  let handle: Handle | undefined;
  try {
    handle = yield* perform<FileOp, Handle>({ op: "openFolder", path: folder });
    yield { op: "fsync", handle };
  } catch (error) {
    if (!NO_FOLDER_SYNC.has(codeOf(error))) throw error;
  } finally {
    if (handle !== undefined) yield { op: "close", handle };
  }
}

/** The steps of `writeFileAtomic()` and `writeFileAtomicSync()`. */
function* writeSteps(path: string, data: string | Uint8Array | AsyncIterable<Uint8Array>, options: WriteFileAtomicOptions): Steps<void> {
  const budget = budgetOf(options.renameRetryMs);
  const target = yield* targetOf(path, budget);
  const mode = options.mode ?? (yield* modeOf(target, budget));
  const flush = options.fsync ?? true;
  const temp = tempPathOf(target, options.tempName);
  let created = false;
  let handle: Handle | undefined;
  try {
    handle = yield* retrySteps<Handle>({ op: "create", path: temp, mode: createModeOf(mode) }, budget);
    created = true;
    yield { op: "write", handle, data, encoding: options.encoding ?? "utf8" };
    // The umask changes the mode of the open, and a secret file starts at 0o600, so the function sets the final mode
    if (mode !== undefined) yield { op: "fchmod", handle, mode };
    if (flush) yield { op: "fsync", handle };
    // A close that fails also frees the descriptor. A second close can then close the file of another caller, which has the same number
    const written = handle;
    handle = undefined;
    yield { op: "close", handle: written };
    yield* retrySteps({ op: "rename", from: temp, to: target }, budget);
  } catch (error) {
    if (handle !== undefined) {
      try {
        yield { op: "close", handle };
      } catch {
        // The error of the write is the error that the caller gets
      }
    }
    if (created) yield* removeTemp(temp, budget);
    throw error;
  }
  if (flush) yield* syncFolder(dirname(target));
}

/** This function tells if the removal of a file failed because the file is read-only. Windows does not remove such a file. */
const isReadOnly = (error: unknown): boolean => codeOf(error) === "EPERM";

/** The removal of a file, also of a read-only file of Windows: the function clears the flag and tries again. */
async function removeFile(path: string): Promise<void> {
  try {
    await unlink(path);
  } catch (error) {
    if (!isReadOnly(error)) throw error;
    await chmod(path, 0o666);
    await unlink(path);
  }
}

/** The sync form of `removeFile()`. */
function removeFileSync(path: string): void {
  try {
    unlinkSync(path);
  } catch (error) {
    if (!isReadOnly(error)) throw error;
    chmodSync(path, 0o666);
    unlinkSync(path);
  }
}

/** The async operations of the file system, with `node:fs/promises`. */
async function doAsync(op: FileOp): Promise<unknown> {
  switch (op.op) {
    case "realpath":
      return realpath(op.path);
    case "mode":
      return (await stat(op.path)).mode & 0o7777;
    case "create":
      return open(op.path, "wx", op.mode);
    case "openFolder":
      return open(op.path, "r");
    case "write":
      return (op.handle as FileHandle).writeFile(op.data, { encoding: op.encoding });
    case "fchmod":
      return (op.handle as FileHandle).chmod(op.mode);
    case "fsync":
      return (op.handle as FileHandle).sync();
    case "close":
      return (op.handle as FileHandle).close();
    case "rename":
      return rename(op.from, op.to);
    case "remove":
      return removeFile(op.path);
    case "call":
      return op.call();
    case "sleep":
      return sleep(op.ms);
  }
}

let sleeper: Int32Array | undefined;

/** The sync operations of the file system, with `node:fs`. A wait blocks the thread with `Atomics.wait()`. */
function doSync(op: FileOp): unknown {
  switch (op.op) {
    case "realpath":
      return realpathSync.native(op.path);
    case "mode":
      return statSync(op.path).mode & 0o7777;
    case "create":
      return openSync(op.path, "wx", op.mode);
    case "openFolder":
      return openSync(op.path, "r");
    case "write":
      return writeFileSync(op.handle as number, op.data as string | Uint8Array, { encoding: op.encoding });
    case "fchmod":
      return fchmodSync(op.handle as number, op.mode);
    case "fsync":
      return fsyncSync(op.handle as number);
    case "close":
      return closeSync(op.handle as number);
    case "rename":
      return renameSync(op.from, op.to);
    case "remove":
      return removeFileSync(op.path);
    case "call":
      return op.call();
    case "sleep":
      sleeper ??= new Int32Array(new SharedArrayBuffer(4));
      return Atomics.wait(sleeper, 0, 0, op.ms);
  }
}

/**
 * This function writes `data` to `path` in one step for each reader. A reader sees the old file or
 * the whole new file. It does not see a part of a file at any time.
 *
 * - The function writes a new temporary file in the folder of the target and flushes it to the disk.
 * - Then it renames the temporary file over the target and flushes the folder. Windows gets no flush of the folder.
 * - On Windows, another program can lock the target, the folder or the temporary file for a short time. Then the function
 *   tries the step again. All the steps of the write have `renameRetryMs` together for their retries.
 * - The data can be a stream of chunks. The function writes each chunk, and it does not keep them all in memory.
 * - After a failure, also a failure of the stream, the function removes the temporary file and throws the error. It stops the stream.
 * - The file keeps the permissions of the target, unless `options.mode` is set. It does not keep the owner.
 * - When the group and the others cannot read the final file, the temporary file gets `0o600` before the write of the data.
 * - When `path` is a symlink, the function replaces the target of the link. A link with no target becomes the new file.
 * - A process that stops before the rename leaves the temporary file. The target keeps its old bytes.
 *
 * Two writes at the same time do not mix: the file gets the data of one of them. The folder must exist.
 * The name of the temporary file is `.<name>.<16 hex digits>.tmp`, unless `options.tempName` gives a name.
 */
export function writeFileAtomic(path: string, data: string | Uint8Array | AsyncIterable<Uint8Array>, options: WriteFileAtomicOptions = {}): Promise<void> {
  if (!isStream(data)) return runAsync(writeSteps(path, data, options), doAsync);
  // A step before the write can fail, and a read stream can fail to open its file before the write starts
  const waiting = new WaitingStreams();
  waiting.add(data);
  return runAsync(writeSteps(path, waiting.read(data), options), doAsync).finally(() => waiting.release());
}

/**
 * This function is the sync form of `writeFileAtomic()`. It does the same steps, with the same
 * options and the same errors.
 *
 * - It blocks the thread until the file is in place.
 * - On Windows, a locked target can block the thread for `renameRetryMs` (2000 by default) while the function tries a step again.
 */
export function writeFileAtomicSync(path: string, data: string | Uint8Array, options: WriteFileAtomicOptions = {}): void {
  runSync(writeSteps(path, data, options), doSync);
}

/**
 * This function renames `from` to `to`, and replaces a file at `to`. On Windows, an open handle of the target blocks
 * the rename for a short time. Then the function tries the rename again for `renameRetryMs`.
 *
 * It throws the last error when the time is over, and each other error at once. The file at `from` then stays.
 * It does not flush the file or the folder.
 */
export function renameWithRetry(from: string, to: string, options: RenameRetryOptions = {}): Promise<void> {
  return runAsync(retrySteps<void>({ op: "rename", from, to }, budgetOf(options.renameRetryMs)), doAsync);
}

/** This function is the sync form of `renameWithRetry()`. On Windows, a locked target can block the thread for `renameRetryMs`. */
export function renameWithRetrySync(from: string, to: string, options: RenameRetryOptions = {}): void {
  runSync(retrySteps({ op: "rename", from, to }, budgetOf(options.renameRetryMs)), doSync);
}

/**
 * This function calls `operation`, and calls it again while another program locks the file: after `EPERM`, `EACCES` or
 * `EBUSY`, for `retryMs`. Use it for an operation that the package does not have, for example a delete or an append.
 *
 * It gives the value of `operation`. It throws the last error when the time is over, and each other error at once.
 * The operation can run many times, so a call that fails must leave nothing behind. On a system other than Windows, the
 * default is one call, because these codes there tell that the user has no permission.
 */
export function retryWhileLocked<T>(operation: () => T | Promise<T>, options: LockRetryOptions = {}): Promise<T> {
  return runAsync(retrySteps<T>({ op: "call", call: operation }, budgetOf(options.retryMs)), doAsync);
}

/** This function is the sync form of `retryWhileLocked()`. A locked file can block the thread for `retryMs`. */
export function retryWhileLockedSync<T>(operation: () => T, options: LockRetryOptions = {}): T {
  return runSync(retrySteps<T>({ op: "call", call: operation }, budgetOf(options.retryMs)), doSync);
}
