/**
 * The list of a tar or tar.gz archive: the header of each entry, from chunks of bytes, with `node:zlib` only.
 *
 * The reader skips the body of each entry, thus memory does not hold the archive. It reads the ustar format, the PAX
 * headers and the long names of GNU tar. It does not throw on bad input. It gives a typed error.
 *
 * Tar programs do not agree on each archive. When a list and an extraction read two different archives in the same
 * bytes, a check of the list protects nothing. The reader thus refuses a header that two tar programs read in two ways.
 */

import { pipeline } from "node:stream";
import { createGunzip } from "node:zlib";

import type { AbortOptions } from "./abort.ts";
import { limitOf } from "./limits.ts";
import { isStream, WaitingStreams } from "./waiting-streams.ts";

/**
 * The kind of a tar entry. `other` is a device, a FIFO, a sparse file, the label of a volume or a type that the reader
 * does not know. Many tar programs extract an unknown type as a file.
 */
export type TarEntryKind = "file" | "directory" | "symlink" | "hardlink" | "other";

/** The header of one entry of a tar archive. */
export interface TarEntryInfo {
  /** The path as the archive has it. It can be absolute or have `..`. Join it to a folder only after a check of the entries with `findEscapes`. */
  readonly name: string;
  readonly kind: TarEntryKind;
  /** The size of the body. For a sparse file, it is the size of the extracted file, with its holes. */
  readonly size: number;
  /** The permission bits, or `null` when the header has no valid mode. */
  readonly mode: number | null;
  /** The time of the last change, or `null` when the header has no valid time. */
  readonly modified: Date | null;
  /** The target of a symbolic link or a hard link, as the archive has it. `null` for the other kinds. */
  readonly linkTarget: string | null;
}

/** The limits of one list. A limit that is less than 0 or not a number is a `RangeError`. */
export interface TarLimits {
  /**
   * The largest count of entries. The default is `DEFAULT_TAR_LIMITS.entries`. It also limits the headers that are not
   * entries: the reader reads at most four headers for each permitted entry, and 1,024 more.
   */
  readonly entries?: number | undefined;
  /** The largest sum of the sizes of all entries. A sparse file counts with the larger one of its body and its extracted file. The default is `DEFAULT_TAR_LIMITS.totalBytes`. */
  readonly totalBytes?: number | undefined;
}

/** The default limits: 65,535 entries, and 1 GiB for the sum of the sizes. */
export const DEFAULT_TAR_LIMITS: { readonly entries: number; readonly totalBytes: number } = Object.freeze({
  entries: 0xffff,
  totalBytes: 1024 * 1024 * 1024,
});

/**
 * The kinds of error of a list.
 *
 * - `not-tar`: the bytes do not start with a tar header, and they are not an archive with no entries.
 * - `truncated`: the bytes end in the body of an entry or in the gzip data.
 * - `bad-record`: a header is damaged, tar programs read it in different ways, or a name is not valid UTF-8.
 * - `limit`: the archive has more entries, more headers or more bytes than a limit. An extended header of more than 1 MiB or
 *   16,384 records has this kind too. An archive of more than 1 MiB of zeros also has it.
 * - `gunzip`: the gzip data is not valid.
 */
export const TAR_ERROR_KINDS = ["not-tar", "truncated", "bad-record", "limit", "gunzip"] as const;

/** One kind of error of a list. */
export type TarErrorKind = (typeof TAR_ERROR_KINDS)[number];

/** The error of a list. */
export interface TarError {
  readonly kind: TarErrorKind;
  /** The cause, in one sentence. */
  readonly message: string;
  /** The name of the entry with the error, when the error is in one entry. */
  readonly entry?: string;
}

/** The result of a list: the entries, or the error that stopped the list. */
export type TarListResult = { readonly ok: true; readonly entries: readonly TarEntryInfo[] } | { readonly ok: false; readonly error: TarError };

const BLOCK = 512;
/** The largest body of a PAX header or of a GNU long name. */
const MAX_META_BYTES = 1024 * 1024;
/** The most zero bytes of an archive with no entries. GNU tar writes 10,240. */
const MAX_EMPTY_BYTES = 1024 * 1024;

/** The most records of a PAX header. Real headers have less than 100, and small records are the most costly ones to read. */
const MAX_PAX_RECORDS = 16_384;

/** The headers for one entry: a PAX header, two GNU long names and the header of the entry. */
const HEADERS_PER_ENTRY = 4;
/** The headers that an archive can have for no entry, and for the extensions of its sparse files. */
const MORE_HEADERS = 1024;

/** This exception carries the error to `listTarEntries`, which gives it as a result. */
class Refusal extends Error {
  readonly error: TarError;

  constructor(kind: TarErrorKind, message: string, entry?: string) {
    super(message);
    this.error = entry === undefined || entry === "" ? { kind, message } : { kind, message, entry };
  }
}

/** The kind of each known type. Each other type gives an entry with the kind `other`, because other programs extract it. */
const KINDS: ReadonlyMap<string, TarEntryKind> = new Map<string, TarEntryKind>([
  ["0", "file"],
  ["7", "file"],
  ["5", "directory"],
  ["2", "symlink"],
  ["1", "hardlink"],
]);
/** Links, devices, FIFOs and volume labels have no body. A tar program that skips one finds another next header. */
const NO_BODY = new Set(["1", "2", "3", "4", "6", "V"]);
const META = new Set(["x", "X", "g", "L", "K"]);

const loose = new TextDecoder("utf-8", { ignoreBOM: true });
const strict = new TextDecoder("utf-8", { ignoreBOM: true, fatal: true });

/** This function gives the bytes of a field up to its first zero byte. */
function untilZero(bytes: Uint8Array): Uint8Array {
  const end = bytes.indexOf(0);
  return end < 0 ? bytes : bytes.subarray(0, end);
}

/** This function gives the text of a field that is not a name of an entry. */
function text(bytes: Uint8Array): string {
  return loose.decode(untilZero(bytes));
}

/** This function gives a name or a target. With a replacement character for each wrong byte, two names of the archive can become one. */
function nameOf(bytes: Uint8Array): string {
  try {
    return strict.decode(untilZero(bytes));
  } catch {
    throw new Refusal("bad-record", "A name is not valid UTF-8.", text(bytes));
  }
}

/** This function gives each byte of a field as one character, for the fields that are ASCII. */
function ascii(bytes: Uint8Array): string {
  return String.fromCharCode(...bytes);
}

/** This function reads a base-256 number. The first byte is 0x80, or 0xff for a negative number. */
function base256(field: Uint8Array): number | undefined {
  if (field[0] !== 0x80 && field[0] !== 0xff) return undefined;
  let value = field[0] === 0xff ? -1n : 0n;
  for (const byte of field.subarray(1)) value = value * 256n + BigInt(byte);
  const number = Number(value);
  return Number.isSafeInteger(number) ? number : undefined;
}

/** This function reads a mode or a time: octal digits, or base 256 when the first bit is set. */
function octalField(field: Uint8Array): number | undefined {
  if (field[0]! >= 0x80) return base256(field);
  const value = Number.parseInt(text(field).trim(), 8);
  return Number.isNaN(value) ? undefined : value;
}

/** This function reads the size. The size sets the place of the next header, so a field with another character has no value. */
function sizeOf(field: Uint8Array): number | undefined {
  if (field[0]! >= 0x80) {
    const size = base256(field);
    return size !== undefined && size >= 0 ? size : undefined;
  }
  const digits = /^ *([0-7]*) *\0*$/.exec(ascii(field))?.[1];
  return digits === undefined ? undefined : Number.parseInt(digits || "0", 8);
}

function dateOf(seconds: number | undefined): Date | undefined {
  if (seconds === undefined) return undefined;
  const date = new Date(seconds * 1000);
  return Number.isNaN(date.getTime()) ? undefined : date;
}

/** The fields of a PAX header that the list uses. */
interface Pax {
  path?: string;
  linkpath?: string;
  size?: number;
  modified?: Date;
  sparse?: boolean;
  /** The name of a sparse file. The path of its header is a name that the writer made up, for a program that does not know sparse files. */
  sparseName?: string;
  /** The size of a sparse file with its holes. */
  sparseSize?: number;
}

/** This function gives a size of a PAX header. A size that programs can read in two ways can hide the next header. */
function paxSize(value: string): number {
  const size = Number(value);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(size)) throw new Refusal("bad-record", "A PAX header has a size that is not valid.");
  return size;
}

/** This function sets the field of `pax` for one record. It ignores a key that the list does not use. */
function setPax(pax: Pax, key: string, value: Uint8Array): void {
  if (key === "path" || key === "linkpath") pax[key] = nameOf(value);
  else if (key === "size") pax.size = paxSize(loose.decode(value));
  else if (key === "mtime") {
    // The function `Number` also reads an empty text and `0x10`. Such a time does not replace the time of the header
    const seconds = text(value);
    const modified = /^-?\d+(?:\.\d+)?$/.test(seconds) ? dateOf(Number(seconds)) : undefined;
    if (modified !== undefined) pax.modified = modified;
  } else if (key.startsWith("GNU.sparse.")) {
    pax.sparse = true;
    if (key === "GNU.sparse.name") pax.sparseName = nameOf(value);
    else if (key === "GNU.sparse.realsize" || key === "GNU.sparse.size") pax.sparseSize = paxSize(loose.decode(value));
  }
}

/** This function reads the records of a PAX header: `<length> <key>=<value>\n`. A record that is not valid can hide a size. */
function readPax(bytes: Uint8Array): Pax {
  const pax: Pax = {};
  let records = 0;
  for (let at = 0; at < bytes.length && bytes[at] !== 0; ) {
    if (++records > MAX_PAX_RECORDS) throw new Refusal("limit", `A PAX header has more than ${MAX_PAX_RECORDS} records.`);
    let start = at;
    let length = 0;
    // The digits of a length that fits in 1 MiB, with a margin for zeros at the start
    for (let digit = bytes[start]! - 0x30; digit >= 0 && digit <= 9 && start < at + 31; digit = bytes[++start]! - 0x30) length = length * 10 + digit;
    const end = at + length;
    const valid = start > at && bytes[start] === 0x20 && bytes[start + 1] !== 0x20 && bytes[start + 1] !== 0x09;
    start++;
    if (!valid || end <= start || end > bytes.length || bytes[end - 1] !== 0x0a) throw new Refusal("bad-record", "A PAX header has a record that is not valid.");
    const equals = bytes.indexOf(0x3d, start);
    if (equals < 0 || equals >= end - 1) throw new Refusal("bad-record", "A PAX header has a record with no value.");
    // Each key that the list uses has 4 to 32 bytes. The others need no text
    const size = equals - start;
    if (size >= 4 && size <= 32) setPax(pax, ascii(bytes.subarray(start, equals)), bytes.subarray(equals + 1, end - 1));
    at = end;
  }
  return pax;
}

/** The reader of the blocks. It keeps one chunk of the source. */
class Blocks {
  readonly #source: AsyncIterator<Uint8Array>;
  #chunk: Uint8Array = new Uint8Array(0);

  constructor(source: AsyncIterator<Uint8Array>) {
    this.#source = source;
  }

  /** This method makes sure that the chunk has bytes. It gives `false` at the end of the source. */
  async #fill(): Promise<boolean> {
    while (this.#chunk.length === 0) {
      const next = await this.#source.next();
      if (next.done === true) return false;
      this.#chunk = next.value;
    }
    return true;
  }

  /** This method gives `size` bytes, or fewer at the end of the source. */
  async read(size: number): Promise<Uint8Array> {
    if (this.#chunk.length >= size) {
      const bytes = this.#chunk.subarray(0, size);
      this.#chunk = this.#chunk.subarray(size);
      return bytes;
    }
    const bytes = new Uint8Array(size);
    let at = 0;
    while (at < size && (await this.#fill())) {
      const part = this.#chunk.subarray(0, size - at);
      bytes.set(part, at);
      at += part.length;
      this.#chunk = this.#chunk.subarray(part.length);
    }
    return bytes.subarray(0, at);
  }

  /** This method skips `size` bytes. It gives `false` when the source ends before. */
  async skip(size: number): Promise<boolean> {
    let left = size;
    while (left > 0 && (await this.#fill())) {
      const part = Math.min(left, this.#chunk.length);
      this.#chunk = this.#chunk.subarray(part);
      left -= part;
    }
    return left === 0;
  }
}

/**
 * This function tells if each byte of `head` and of the rest of the source is zero.
 * It throws a `Refusal` for more than `MAX_EMPTY_BYTES` of zeros, because such a source can have no end.
 */
async function isEmpty(head: Uint8Array, blocks: Blocks): Promise<boolean> {
  let bytes = 0;
  for (let part = head; part.length > 0; part = await blocks.read(BLOCK)) {
    bytes += part.length;
    if (part.some((byte) => byte !== 0)) return false;
    if (bytes > MAX_EMPTY_BYTES) throw new Refusal("limit", `The bytes start with more than ${MAX_EMPTY_BYTES} bytes of zeros.`);
  }
  return bytes > 0;
}

/** This function checks the sum of a header. It gives `null` for a block with no sum and no other byte: the end of an archive. */
function hasValidSum(block: Uint8Array): boolean | null {
  let sum = 8 * 0x20;
  let high = 0;
  for (let i = 0; i < BLOCK; i++) {
    if (i >= 148 && i < 156) continue;
    sum += block[i]!;
    high += block[i]! >> 7;
  }
  const digits = /^[\t-\r ]*([0-7]+)(?:$|[\0\t-\r ])/.exec(ascii(block.subarray(148, 156)))?.[1];
  if (digits === undefined) return sum === 8 * 0x20 ? null : false;
  const stored = Number.parseInt(digits, 8);
  // Some old tar programs wrote the sum of signed bytes
  return stored === sum || stored === sum - 256 * high;
}

/** This function tells if each of `count` extents of a GNU sparse header has an offset and a length. */
function extentsUsed(block: Uint8Array, start: number, count: number): boolean {
  for (let i = 0; i < count; i++) if (block[start + i * 24] === 0 || block[start + i * 24 + 12] === 0) return false;
  return true;
}

/** The count of the header blocks. A header with no body adds nothing to the sum of the sizes, so it needs its own limit. */
class HeaderCount {
  readonly #limit: number;
  #count = 0;

  constructor(entries: number) {
    this.#limit = entries * HEADERS_PER_ENTRY + MORE_HEADERS;
  }

  /** This method counts one header block. It throws a `Refusal` over the limit. */
  add(): void {
    if (++this.#count > this.#limit) throw new Refusal("limit", `The archive has more than ${this.#limit} header blocks.`);
  }
}

/** The headers before an entry that change it. */
interface Pending {
  pax?: Pax;
  longPath?: string;
  longLink?: string;
}

/** This function reads the body of an extended header into `pending`, or gives the new global fields. */
function applyMeta(type: string, body: Uint8Array, pending: Pending, global: Pax): Pax {
  if (type === "L") pending.longPath = nameOf(body);
  else if (type === "K") pending.longLink = nameOf(body);
  else {
    const pax = readPax(body);
    if (type === "g") {
      if ([pax.size, pax.path, pax.linkpath, pax.sparseName, pax.sparseSize].some((field) => field !== undefined)) {
        throw new Refusal("bad-record", "A global PAX header sets a size or a path. Tar programs do not agree on it.");
      }
      return { ...global, ...pax };
    }
    if ((pax.path !== undefined && pending.longPath !== undefined) || (pax.linkpath !== undefined && pending.longLink !== undefined)) {
      throw new Refusal("bad-record", "An entry has a PAX name and a GNU long name. Tar programs do not agree on the name.");
    }
    pending.pax = pax;
  }
  return global;
}

/** This function reads the headers. It throws a `Refusal` for each error of the archive. */
async function readHeaders(blocks: Blocks, limits: { readonly entries: number; readonly totalBytes: number }): Promise<TarEntryInfo[]> {
  const found: TarEntryInfo[] = [];
  const headers = new HeaderCount(limits.entries);
  let first = true;
  let total = 0;
  let globals = 0;
  let global: Pax = {};
  let pending: Pending = {};
  for (;;) {
    const block = await blocks.read(BLOCK);
    if (block.length < BLOCK) {
      if (first && !(await isEmpty(block, blocks))) throw new Refusal("not-tar", "The bytes are shorter than one tar header.");
      return found;
    }
    const valid = hasValidSum(block);
    if (valid === null) {
      if (first) {
        if (!(await isEmpty(block, blocks))) throw new Refusal("not-tar", "The bytes start with a block of zeros, and other bytes follow it.");
        return found;
      }
      // Two blocks of zeros are the end. For one block, some programs stop and other programs read the next header
      const second = await blocks.read(BLOCK);
      if (second.length === BLOCK && hasValidSum(second) !== null) throw new Refusal("bad-record", "Other bytes follow one block of zeros. Tar programs do not agree on the end.");
      return found;
    }
    if (!valid) throw first ? new Refusal("not-tar", "The bytes do not start with a tar header.") : new Refusal("bad-record", "A header has a wrong checksum.");
    first = false;
    headers.add();

    const magic = ascii(block.subarray(257, 265));
    const gnu = magic === "ustar  \0";
    const posix = magic.startsWith("ustar\0");
    // Python adds a prefix to the name for each magic, and other programs only for the magic of ustar
    if (!posix && !gnu && block.subarray(345, 500).some((byte) => byte !== 0)) throw new Refusal("bad-record", "A header has a path prefix and an unknown magic.");

    let type = block[156] === 0 ? "0" : ascii(block.subarray(156, 157));
    const meta = META.has(type);
    // An extended header describes the next entry, and not another extended header before that entry
    const { pax = {}, longPath, longLink } = meta ? {} : pending;
    // The field of the header can have a long name with a cut in the middle of a character, so the list reads it only when it is the name
    const field = pax.path ?? longPath ?? (meta ? text : nameOf)(block.subarray(0, 100));
    let name = field;
    if (pax.path === undefined && longPath === undefined && posix) {
      const prefix = (meta ? text : nameOf)(block.subarray(345, block[475] === 0 ? 475 : 500));
      if (prefix !== "") name = `${prefix}/${field}`;
    }
    const size = type === "5" ? 0 : (pax.size ?? sizeOf(block.subarray(124, 136)));
    if (size === undefined) throw new Refusal("bad-record", "A header has a size that is not valid.", name);
    if (type === "5" && (pax.size ?? 0) !== 0) throw new Refusal("bad-record", "A folder has a size in its PAX header. Tar programs do not agree on it.", name);
    // Old tar programs marked a folder only with the slash at the end
    if (type === "0" && field.endsWith("/")) type = "5";
    if (size !== 0 && (NO_BODY.has(type) || (!meta && type !== "D" && name.endsWith("/")))) {
      throw new Refusal("bad-record", "An entry of a kind with no body has a size. Tar programs do not agree on it.", name);
    }
    if (block[482] !== 0) {
      const sparse = type === "S";
      if (sparse ? !gnu || !extentsUsed(block, 386, 4) : gnu && block[386] !== 0) throw new Refusal("bad-record", "A header has a GNU sparse extension that is not valid.", name);
      if (sparse) await skipExtents(blocks, headers, name);
    }
    // Only a file can have holes. The old format of GNU tar has the size with the holes in the header
    const real = type === "S" && gnu ? sizeOf(block.subarray(483, 495)) : KINDS.get(type) === "file" ? pax.sparseSize : 0;
    if (real === undefined && type === "S") throw new Refusal("bad-record", "A sparse file has a size that is not valid.", name);
    const extracted = Math.max(size, real ?? 0);
    total += extracted;
    if (total > limits.totalBytes) throw new Refusal("limit", `The entries have more than the limit of ${limits.totalBytes} bytes.`, name);

    if (meta) {
      if (type === "g" && ++globals > limits.entries) throw new Refusal("limit", `The archive has more global headers than the limit of ${limits.entries} entries.`);
      if (size > MAX_META_BYTES) throw new Refusal("limit", `An extended header has more than ${MAX_META_BYTES} bytes.`);
      const twice = type === "L" ? pending.longPath !== undefined : type === "K" ? pending.longLink !== undefined : false;
      if (type !== "g" && (twice || pending.pax !== undefined)) throw new Refusal("bad-record", "An entry has two extended headers of one kind, or a GNU long name after a PAX header.");
      const body = await blocks.read(size);
      if (body.length < size || !(await blocks.skip(padding(size)))) throw new Refusal("truncated", "The bytes end in an extended header.");
      if (size > 0) global = applyMeta(type, body, pending, global);
      continue;
    }
    pending = {};

    if (name === "") throw new Refusal("bad-record", "A header has no name.");
    const link = type === "1" || type === "2";
    const linkTarget = link ? (pax.linkpath ?? longLink ?? nameOf(block.subarray(157, 257))) : null;
    if (linkTarget === "") throw new Refusal("bad-record", "A link has no target.", name);
    const kind = KINDS.get(type) ?? "other";
    if (found.length >= limits.entries) throw new Refusal("limit", `The archive has more entries than the limit of ${limits.entries}.`);
    const mode = octalField(block.subarray(100, 108));
    const modified = pax.modified ?? global.modified ?? dateOf(octalField(block.subarray(136, 148)));
    const sparse = kind === "file" && (pax.sparse === true || global.sparse === true);
    if (sparse && pax.sparseName === "") throw new Refusal("bad-record", "A sparse file has no name.");
    found.push({ name: sparse ? (pax.sparseName ?? name) : name, kind: sparse ? "other" : kind, size: extracted, mode: mode === undefined ? null : mode & 0o7777, modified: modified ?? null, linkTarget });
    if (!(await blocks.skip(size + padding(size)))) throw new Refusal("truncated", "The bytes end in the body of an entry.", name);
  }
}

/** This function gives the count of bytes from the end of a body to the next block. */
function padding(size: number): number {
  return (BLOCK - (size % BLOCK)) % BLOCK;
}

/** This function skips the extension blocks of a GNU sparse header. They come before the body, and the size does not count them. */
async function skipExtents(blocks: Blocks, headers: HeaderCount, name: string): Promise<void> {
  for (;;) {
    const block = await blocks.read(BLOCK);
    if (block.length < BLOCK) throw new Refusal("truncated", "The bytes end in a GNU sparse extension.", name);
    headers.add();
    if (block[504] === 0) return;
    if (!extentsUsed(block, 0, 21)) throw new Refusal("bad-record", "A GNU sparse extension has an extent with no data.", name);
  }
}

/** This generator gives the chunks of `source`, up to an abort of the signal. A return closes the source. */
async function* chunksOf(source: AsyncIterable<Uint8Array> | Iterable<Uint8Array>, signal: AbortSignal | undefined): AsyncGenerator<Uint8Array, void, undefined> {
  signal?.throwIfAborted();
  for await (const chunk of source) {
    signal?.throwIfAborted();
    yield chunk;
  }
}

/** This generator gives the chunks of `head`, and then the rest of `source`. It closes the source at the end. */
async function* withHead(head: readonly Uint8Array[], source: AsyncIterator<Uint8Array>): AsyncGenerator<Uint8Array, void, undefined> {
  try {
    yield* head;
    for (let next = await source.next(); next.done !== true; next = await source.next()) yield next.value;
  } finally {
    await source.return?.();
  }
}

/** This function gives the bytes of the tar archive in `source`. It inflates the bytes when they start with the magic of gzip. */
async function tarBytes(source: AsyncIterator<Uint8Array>): Promise<AsyncIterator<Uint8Array>> {
  const head: Uint8Array[] = [];
  const start: number[] = [];
  while (start.length < 2) {
    const next = await source.next();
    if (next.done === true) break;
    head.push(next.value);
    start.push(...next.value.subarray(0, 2));
  }
  const chunks = withHead(head, source);
  if (start[0] !== 0x1f || start[1] !== 0x8b) return chunks;
  // The loop over the inflater gets its error, so the callback has no work
  const inflated = pipeline(chunks, createGunzip(), () => undefined);
  return inflated[Symbol.asyncIterator]() as AsyncIterator<Uint8Array>;
}

/** This function gives the refusal of an error of zlib, or `undefined` for an error of the source. */
function gunzipRefusal(error: unknown): Refusal | undefined {
  const code = error instanceof Error && "code" in error ? String(error.code) : "";
  if (code === "Z_BUF_ERROR") return new Refusal("truncated", "The gzip data ends too early.");
  return code.startsWith("Z_") ? new Refusal("gunzip", "The gzip data is not valid.") : undefined;
}

/**
 * This function gives the entries of the tar or tar.gz archive in `source`, in the order of the archive. A read stream
 * of `node:fs` is a source, and `[bytes]` is a source with one chunk. The gzip magic selects the inflater.
 *
 * - The function reads the source only up to the end mark of the archive, or up to the header over a limit. It then
 *   closes the source.
 * - It gives folders, links and special files too. An archive with only zero bytes is an archive with no entries.
 * - It gives a sparse file with the name and the size that GNU tar and Python extract, and not with the name of its header.
 * - It gives an entry with the kind `other` for each type that it does not know, and for the label of a volume. Some tar
 *   programs extract such an entry as a file.
 * - An error of the source itself, for example a missing file, rejects the promise.
 * - An abort of `limits.signal` stops the list and closes the source. It destroys a Node stream at once. Another iterable stops after its
 *   next chunk. The promise rejects with the reason of the signal.
 */
export async function listTarEntries(source: AsyncIterable<Uint8Array> | Iterable<Uint8Array>, limits: TarLimits & AbortOptions = {}): Promise<TarListResult> {
  const all = { entries: limitOf("entries", limits.entries, DEFAULT_TAR_LIMITS.entries), totalBytes: limitOf("totalBytes", limits.totalBytes, DEFAULT_TAR_LIMITS.totalBytes) };
  const { signal } = limits;
  const waiting = new WaitingStreams();
  // After an abort, the list does not start, and it must also stop a stream with no read yet
  if (isStream(source)) waiting.add(source);
  const stop = (): void => void waiting.release();
  signal?.addEventListener("abort", stop, { once: true });
  let bytes: AsyncIterator<Uint8Array> | undefined;
  try {
    bytes = await tarBytes(chunksOf(isStream(source) ? waiting.read(source) : source, signal));
    return { ok: true, entries: await readHeaders(new Blocks(bytes), all) };
  } catch (error) {
    signal?.throwIfAborted();
    const refusal = error instanceof Refusal ? error : gunzipRefusal(error);
    if (refusal === undefined) throw error;
    return { ok: false, error: refusal.error };
  } finally {
    signal?.removeEventListener("abort", stop);
    await bytes?.return?.();
    await waiting.release();
  }
}
