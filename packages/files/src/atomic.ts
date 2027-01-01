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
  fstatSync,
  fsyncSync,
  lstatSync,
  openSync,
  readdirSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
  type Stats,
} from "node:fs";
import { chmod, lstat, open, readdir, realpath, rename, stat, unlink, type FileHandle } from "node:fs/promises";
import { basename, dirname, join, resolve, sep } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { AbortOptions } from "./abort.ts";
import { codeOf, isMissing } from "./fs-errors.ts";
import { limitOf } from "./limits.ts";
import { budgetOf, isLocked, REAL_SYSTEM, retrySteps, type Budget, type SleepOp } from "./lock-retry.ts";
import { perform, runAsync, runSync } from "./steps.ts";
import { isStream, WaitingStreams } from "./waiting-streams.ts";

export type { AbortOptions } from "./abort.ts";
export { WINDOWS_RENAME_RETRY_MS } from "./lock-retry.ts";

/** The options of `retryWhileLocked()` and `retryWhileLockedSync()`. */
export interface LockRetryOptions {
  /**
   * The time in milliseconds to try the operation again after `EPERM`, `EACCES` or `EBUSY`. The default
   * is 2000 on Windows and 0 on the other platforms.
   */
  readonly retryMs?: number | undefined;
}

/** The options of `renameWithRetry()` and `renameWithRetrySync()`. */
export interface RenameRetryOptions {
  /**
   * The time in milliseconds to try a step again after `EPERM`, `EACCES` or `EBUSY`. The default
   * is 2000 on Windows and 0 on the other platforms. All the steps of one write share this time.
   */
  readonly renameRetryMs?: number | undefined;
}

/** The options of `writeFileAtomic()` and `writeFileAtomicSync()`. */
export interface WriteFileAtomicOptions extends RenameRetryOptions {
  /** The encoding of a string `data`. The default is `utf8`. */
  readonly encoding?: BufferEncoding | undefined;
  /**
   * The permissions of the file. Without it, the file keeps the permissions of the target. A new
   * file gets `0o666` less the umask. When the file gets a new owner or group, it does not keep the setuid and the setgid bit.
   */
  readonly mode?: number | undefined;
  /** With `false`, the function does not flush the file and its folder to the disk. The default is `true`. */
  readonly fsync?: boolean | undefined;
  /**
   * The function that gives the name of the temporary file. It gets the absolute path of the target,
   * after the function follows a symlink.
   *
   * The temporary file is in the folder of the target, so a name with `/` or `\` is an error. The
   * default name is `.<name>.<16 hex digits>.tmp`, where `<name>` is the first 32 characters of the
   * name of the target.
   */
  readonly tempName?: ((target: string) => string) | undefined;
}

/** A file system that cannot flush a folder gives these errors. The write is complete without the flush. */
const NO_FOLDER_SYNC = new Set(["EINVAL", "ENOTSUP", "EISDIR", "EBADF", "EPERM", "EACCES"]);

/** The permission bits that let the group and the others read a file. */
const OTHERS_READ = 0o044;

/** A file that the steps open: a `FileHandle` for the async form, a file descriptor for the sync form. */
type Handle = FileHandle | number;

/** One operation of the file system that the steps of a write need. */
type FileOp =
  | { readonly op: "realpath"; readonly path: string }
  | { readonly op: "stat"; readonly path: string }
  | { readonly op: "fstat"; readonly handle: Handle }
  | { readonly op: "create"; readonly path: string; readonly mode: number }
  | { readonly op: "openFolder"; readonly path: string }
  | { readonly op: "write"; readonly signal: AbortSignal | undefined; readonly handle: Handle; readonly data: string | Uint8Array | AsyncIterable<Uint8Array>; readonly encoding: BufferEncoding }
  | { readonly op: "fchmod"; readonly handle: Handle; readonly mode: number }
  | { readonly op: "fsync"; readonly handle: Handle }
  | { readonly op: "close"; readonly handle: Handle }
  | { readonly op: "rename"; readonly from: string; readonly to: string }
  | { readonly op: "remove"; readonly path: string }
  | { readonly op: "readdir"; readonly path: string }
  | { readonly op: "lstat"; readonly path: string }
  | { readonly op: "call"; readonly call: () => unknown }
  | SleepOp;

/** The steps of a write. Each step yields one operation, and the runner gives back its result. */
type Steps<T> = Generator<FileOp, T, unknown>;

/** This function gives an error in the form of `node:fs`. */
const fileError = (code: string, text: string, path: string): Error => Object.assign(new Error(`${code}: ${text}, open '${path}'`), { code, syscall: "open", path });

/**
 * The absolute path of the file to replace. The function follows a symlink, so the link stays a link. A path with a separator at its end
 * is the path of a folder. `resolve` drops the separator, so the function looks for it first.
 */
function* targetOf(path: string, budget: Budget): Steps<string> {
  const absolute = resolve(path);
  if (path.endsWith("/") || path.endsWith(sep)) throw fileError("EISDIR", "illegal operation on a directory", path);
  try {
    return yield* retrySteps<FileOp, string>({ op: "realpath", path: absolute }, budget);
  } catch (error) {
    if (isMissing(error)) return absolute;
    throw error;
  }
}

/**
 * The state of the target, or undefined when the target does not exist. A rename replaces a FIFO, a socket or a device by a normal
 * file, so the function refuses them. The rename itself refuses a folder.
 */
function* stateOf(target: string, budget: Budget): Steps<Stats | undefined> {
  let state: Stats;
  try {
    state = yield* retrySteps<FileOp, Stats>({ op: "stat", path: target }, budget);
  } catch (error) {
    if (isMissing(error)) return undefined;
    throw error;
  }
  if (state.isFile() || state.isDirectory()) return state;
  throw fileError("ENOTSUP", "the target is not a normal file", target);
}

/** The setuid and the setgid bit. A program with one of them runs with the rights of its owner or of its group. */
const SPECIAL = 0o6000;

/** The permission bits that the new file keeps from the target. With a new owner or group, a special bit gives the rights of another user. */
function* keptModeOf(target: Stats, handle: Handle): Steps<number> {
  const mode = target.mode & 0o7777;
  if ((mode & SPECIAL) === 0) return mode;
  const made = yield* perform<FileOp, Stats>({ op: "fstat", handle });
  return made.uid === target.uid && made.gid === target.gid ? mode : mode & ~SPECIAL;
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
    // An abort of the signal stops the write, and not the removal
    yield* retrySteps<FileOp, void>({ op: "remove", path: temp }, { ...budget, signal: undefined });
  } catch {
    // The temporary file stays
  }
}

/** The flush of the folder, so that the rename is on the disk. Windows cannot open a folder for it. */
function* syncFolder(folder: string): Steps<void> {
  if (REAL_SYSTEM.isWindows()) return;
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
function* writeSteps(path: string, data: string | Uint8Array | AsyncIterable<Uint8Array>, options: WriteFileAtomicOptions & AbortOptions): Steps<void> {
  const { signal } = options;
  const budget = budgetOf("renameRetryMs", options.renameRetryMs, signal);
  const target = yield* targetOf(path, budget);
  const state = yield* stateOf(target, budget);
  const flush = options.fsync ?? true;
  const temp = tempPathOf(target, options.tempName);
  let created = false;
  let handle: Handle | undefined;
  try {
    handle = yield* retrySteps<FileOp, Handle>({ op: "create", path: temp, mode: createModeOf(options.mode ?? state?.mode) }, budget);
    created = true;
    yield { op: "write", handle, data, encoding: options.encoding ?? "utf8", signal };
    const mode = options.mode ?? (state && (yield* keptModeOf(state, handle)));
    // The umask changes the mode of the open, and a secret file starts at 0o600, so the function sets the final mode
    if (mode !== undefined) yield { op: "fchmod", handle, mode };
    if (flush) yield { op: "fsync", handle };
    // A close that fails also frees the descriptor. A second close can then close the file of another caller, which has the same number
    const written = handle;
    handle = undefined;
    yield { op: "close", handle: written };
    yield* retrySteps<FileOp, void>({ op: "rename", from: temp, to: target }, budget);
  } catch (error) {
    if (handle !== undefined) {
      try {
        yield { op: "close", handle };
      } catch {
        // The error of the write is the error that the caller gets
      }
    }
    if (created) yield* removeTemp(temp, budget);
    // An abort shows as the error of the step that it stopped. The caller gets the reason of the signal
    signal?.throwIfAborted();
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
    case "stat":
      return stat(op.path);
    case "fstat":
      return (op.handle as FileHandle).stat();
    case "create":
      return open(op.path, "wx", op.mode);
    case "openFolder":
      return open(op.path, "r");
    case "write":
      return (op.handle as FileHandle).writeFile(op.data, { encoding: op.encoding, signal: op.signal });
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
    case "readdir":
      return readdir(op.path);
    case "lstat":
      return lstat(op.path);
    case "call":
      return op.call();
    case "sleep":
      return sleep(op.ms, undefined, { signal: op.signal }).catch((error: unknown) => {
        // The caller gets the reason of its signal
        op.signal?.throwIfAborted();
        throw error;
      });
  }
}

let sleeper: Int32Array | undefined;

/** The sync operations of the file system, with `node:fs`. A wait blocks the thread with `Atomics.wait()`. */
function doSync(op: FileOp): unknown {
  switch (op.op) {
    case "realpath":
      return realpathSync.native(op.path);
    case "stat":
      return statSync(op.path);
    case "fstat":
      return fstatSync(op.handle as number);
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
    case "readdir":
      return readdirSync(op.path);
    case "lstat":
      return lstatSync(op.path);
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
 * - After the rename, the target has the new bytes. A failure of the flush of the folder throws an error also then.
 * - The file keeps the permissions of the target, unless `options.mode` is set. It does not keep the owner. With another owner or group,
 *   it loses the setuid and the setgid bit.
 * - When the group and the others cannot read the final file, the temporary file gets `0o600` before the write of the data.
 * - When `path` is a symlink, the function replaces the target of the link. A link with no target becomes the new file.
 * - The file is a new file. Another hard link to the old file keeps the old bytes, and it is not a link to the new file.
 * - A target that is not a normal file, for example a FIFO or a device, stays. The function throws `ENOTSUP`. A path with a separator at its
 *   end is the path of a folder, and the function throws `EISDIR`.
 * - `options.signal` stops a write that has not replaced the target. The function then removes the temporary file and throws the reason of
 *   the signal. It destroys a Node stream at once. Another iterable stops after its next chunk.
 * - A process that stops before the rename leaves the temporary file. The target keeps its old bytes. `removeStaleTemps()` removes such files.
 *
 * Two writes at the same time do not mix: the file gets the data of one of them. The folder must exist.
 * The name of the temporary file is `.<name>.<16 hex digits>.tmp`, unless `options.tempName` gives a name.
 */
export function writeFileAtomic(path: string, data: string | Uint8Array | AsyncIterable<Uint8Array>, options: WriteFileAtomicOptions & AbortOptions = {}): Promise<void> {
  if (!isStream(data)) return runAsync(writeSteps(path, data, options), doAsync);
  const { signal } = options;
  // A step before the write can fail, and a read stream can fail to open its file before the write starts
  const waiting = new WaitingStreams();
  waiting.add(data);
  // The write waits for the next chunk, and it does not see the signal before. The end of the stream ends the wait
  const stop = (): void => void waiting.release();
  signal?.addEventListener("abort", stop, { once: true });
  return runAsync(writeSteps(path, waiting.read(data), options), doAsync).finally(() => {
    signal?.removeEventListener("abort", stop);
    return waiting.release();
  });
}

/**
 * This function is the sync form of `writeFileAtomic()`. It does the same steps, with the same
 * options and the same errors.
 *
 * - It blocks the thread until the file is in place.
 * - After the rename, the target has the new bytes. A failure of the flush of the folder throws an error also then.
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
export async function renameWithRetry(from: string, to: string, options: RenameRetryOptions & AbortOptions = {}): Promise<void> {
  return runAsync(retrySteps<FileOp, void>({ op: "rename", from, to }, budgetOf("renameRetryMs", options.renameRetryMs, options.signal)), doAsync);
}

/** This function is the sync form of `renameWithRetry()`. On Windows, a locked target can block the thread for `renameRetryMs`. */
export function renameWithRetrySync(from: string, to: string, options: RenameRetryOptions = {}): void {
  runSync(retrySteps<FileOp, void>({ op: "rename", from, to }, budgetOf("renameRetryMs", options.renameRetryMs)), doSync);
}

/**
 * This function calls `operation`, and calls it again while another program locks the file: after `EPERM`, `EACCES` or
 * `EBUSY`, for `retryMs`. Use it for an operation that the package does not have, for example a delete or an append.
 *
 * It gives the value of `operation`. It throws the last error when the time is over, and each other error at once.
 * The operation can run many times, so a call that fails must leave nothing behind. On a system other than Windows, the
 * default is one call, because these codes there tell that the user has no permission.
 */
export async function retryWhileLocked<T>(operation: () => T | Promise<T>, options: LockRetryOptions & AbortOptions = {}): Promise<T> {
  return runAsync(retrySteps<FileOp, T>({ op: "call", call: operation }, budgetOf("retryMs", options.retryMs, options.signal)), doAsync);
}

/** This function is the sync form of `retryWhileLocked()`. A locked file can block the thread for `retryMs`. */
export function retryWhileLockedSync<T>(operation: () => T, options: LockRetryOptions = {}): T {
  return runSync(retrySteps<FileOp, T>({ op: "call", call: operation }, budgetOf("retryMs", options.retryMs)), doSync);
}

/** The default name of a temporary file: a dot, 1 to 32 characters of the name of the target, 16 hex digits and `.tmp`. */
const TEMP_NAME = /^\..{1,32}\.[0-9a-f]{16}\.tmp$/su;

/**
 * This function tells if `name` has the form of the default temporary files of `writeFileAtomic()`: `.<name>.<16 hex digits>.tmp`.
 * It takes the name of a file, not its path. It does not know a name of `options.tempName`.
 */
export function isAtomicTempName(name: string): boolean {
  return TEMP_NAME.test(name);
}

/** The options of `removeStaleTemps()` and `removeStaleTempsSync()`. */
export interface StaleTempsOptions {
  /**
   * The function removes only a file with no change for more than this time in milliseconds. Give a time that is longer than the longest
   * write. A write of a stream changes its file at each chunk.
   */
  readonly olderThanMs: number;
}

/** The steps of `removeStaleTemps()` and `removeStaleTempsSync()`. */
function* staleSteps(folder: string, { olderThanMs }: StaleTempsOptions): Steps<string[]> {
  const age = limitOf("olderThanMs", olderThanMs, Number.NaN);
  const removed: string[] = [];
  let names: string[];
  try {
    names = yield* perform<FileOp, string[]>({ op: "readdir", path: folder });
  } catch (error) {
    if (isMissing(error)) return removed;
    throw error;
  }
  for (const name of names.filter(isAtomicTempName)) {
    const path = join(folder, name);
    try {
      const state = yield* perform<FileOp, Stats>({ op: "lstat", path });
      if (!state.isFile() || Date.now() - state.mtimeMs <= age) continue;
      yield { op: "remove", path };
      removed.push(path);
    } catch (error) {
      // Another process can remove the file first. A locked file is in use, and the file of another user is not ours
      if (!isMissing(error) && !isLocked(error)) throw error;
    }
  }
  return removed;
}

/**
 * This function removes the temporary files that stopped processes left in `folder`, and gives their paths. It looks for the default names
 * of `writeFileAtomic()` only, and it does not go into the folders below.
 *
 * It removes a file only when its last change is more than `options.olderThanMs` ago. Thus the file of a write that still runs stays. A
 * file that is locked, or that the user cannot remove, also stays. For a folder that does not exist, the list is empty.
 *
 * After an abort of `options.signal`, the function removes no more files. The files that it removed before do not come back.
 */
export function removeStaleTemps(folder: string, options: StaleTempsOptions & AbortOptions): Promise<string[]> {
  return runAsync(staleSteps(folder, options), doAsync, options.signal);
}

/** This function is the sync form of `removeStaleTemps()`. */
export function removeStaleTempsSync(folder: string, options: StaleTempsOptions): string[] {
  return runSync(staleSteps(folder, options), doSync);
}
