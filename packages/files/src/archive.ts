/**
 * Archives: the entries of a ZIP archive from its bytes, and the bytes of a ZIP archive from its entries, with `node:zlib` only.
 *
 * The reader reads the central directory, and then the data of each entry at its local header. It copies a stored
 * entry (method 0) and inflates a deflated entry (method 8). It checks the CRC-32 and the size of each entry.
 *
 * The reader does not throw on bad input. It gives a typed error. Limits on the size of each entry, on the whole archive
 * and on the count of entries stop an archive that expands too much (a zip bomb). The reader refuses ZIP64, archives on
 * more than one disk, encrypted entries and the other methods of compression.
 *
 * An entry has a name, a kind, a mode, its bytes and its time of change. The reader does not check the names. For a write
 * to a folder, `findEscapes` decides if a set of entries stays inside the folder.
 *
 * Programs do not agree on each archive. An archive can hide an entry from a reader that another program extracts. The
 * reader thus refuses an archive with a central directory that does not fill the bytes before the end record.
 *
 * For a large entry, `listZipEntries` gives the records without their bytes. `streamZipEntry` gives the bytes of one
 * entry as chunks, with `node:zlib` and `node:stream`, and keeps only one chunk in memory.
 *
 * `listTarEntries` gives the headers of a tar or tar.gz archive. It reads a stream and skips the bodies.
 */

import { Readable } from "node:stream";
import { setImmediate as turn } from "node:timers/promises";
import { createInflateRaw, deflateRawSync, inflateRawSync } from "node:zlib";

export { ESCAPE_REASONS, findEscapes, type ArchiveEscape, type EscapeEntry, type EscapeReason } from "./archive-escape.ts";
export { DEFAULT_TAR_LIMITS, TAR_ERROR_KINDS, listTarEntries, type TarEntryInfo, type TarEntryKind, type TarError, type TarErrorKind, type TarLimits, type TarListResult } from "./tar.ts";

/**
 * The kind of an entry of an archive. The kind comes from the Unix type of the entry, or from the folder flag of DOS.
 * An entry with no bytes and a `/` at the end of its name is a folder too. `other` is a device, a FIFO or a socket.
 */
export type ArchiveEntryKind = "file" | "directory" | "symlink" | "other";

/** One entry of an archive. */
export interface ArchiveEntry {
  /** The path in the archive, with `/` separators. Join it to a folder only after a check of the entries with `findEscapes`. */
  readonly name: string;
  /** The kind. The bytes of a symbolic link are its target: do not write them as a file. */
  readonly kind: ArchiveEntryKind;
  /** The permission bits, or `null` when the archive has no Unix mode for the entry. */
  readonly mode: number | null;
  /** The target of a symbolic link, as the archive has it. `null` for the other kinds. */
  readonly linkTarget: string | null;
  /** The uncompressed bytes of the file. */
  readonly bytes: Uint8Array;
  /** The time of the last change of the file, or `null` when the archive has no valid time. */
  readonly modified: Date | null;
}

/** The limits of one read. Each limit counts uncompressed bytes. */
export interface ArchiveLimits {
  /** The largest uncompressed size of one entry. The default is `DEFAULT_ARCHIVE_LIMITS.entryBytes`. */
  readonly entryBytes?: number | undefined;
  /** The largest sum of the uncompressed sizes of all entries. The default is `DEFAULT_ARCHIVE_LIMITS.totalBytes`. */
  readonly totalBytes?: number | undefined;
  /** The largest count of entries in the central directory. The default is `DEFAULT_ARCHIVE_LIMITS.entries`. */
  readonly entries?: number | undefined;
}

/** The options of `readZipEntries`. */
export interface ArchiveOptions extends ArchiveLimits {
  /** The value `true` also gives the folder entries: the kind `directory` and no bytes. The default is `false`. */
  readonly folders?: boolean | undefined;
}

/** The default limits: 256 MiB for one entry, 1 GiB for the archive, and 65,535 entries. */
export const DEFAULT_ARCHIVE_LIMITS: { readonly entryBytes: number; readonly totalBytes: number; readonly entries: number } = Object.freeze({
  entryBytes: 256 * 1024 * 1024,
  totalBytes: 1024 * 1024 * 1024,
  entries: 0xffff,
});

/**
 * The kinds of error of a read.
 *
 * - `not-zip`: the bytes have no end record of a ZIP archive.
 * - `truncated`: a record or the data of an entry goes past the end of the bytes.
 * - `bad-record`: a record has a wrong signature or a wrong field, or the central directory does not have the size of its records.
 * - `zip64`: the archive uses ZIP64. This reader does not read it.
 * - `multi-disk`: the archive is on more than one disk.
 * - `encrypted`: an entry is encrypted.
 * - `method`: an entry uses a method of compression other than 0 (stored) or 8 (deflate).
 * - `limit`: an entry, the archive or the count of entries is larger than its limit.
 * - `inflate`: the deflated data of an entry is not valid.
 * - `size`: the uncompressed data of an entry has a size other than the size in the central directory.
 * - `crc`: the CRC-32 of an entry is not the CRC-32 in the central directory.
 */
export const ARCHIVE_ERROR_KINDS = ["not-zip", "truncated", "bad-record", "zip64", "multi-disk", "encrypted", "method", "limit", "inflate", "size", "crc"] as const;

/** One kind of error of a read. */
export type ArchiveErrorKind = (typeof ARCHIVE_ERROR_KINDS)[number];

/** The error of a read. */
export interface ArchiveError {
  readonly kind: ArchiveErrorKind;
  /** The cause, in one sentence. */
  readonly message: string;
  /** The name of the entry with the error, when the error is in one entry. */
  readonly entry?: string;
}

/** The result of a read: the entries, or the error that stopped the read. */
export type ArchiveResult = { readonly ok: true; readonly entries: readonly ArchiveEntry[] } | { readonly ok: false; readonly error: ArchiveError };

const END_SIGNATURE = 0x06054b50;
const ZIP64_LOCATOR_SIGNATURE = 0x07064b50;
const CENTRAL_SIGNATURE = 0x02014b50;
const LOCAL_SIGNATURE = 0x04034b50;
const END_SIZE = 22;
const CENTRAL_SIZE = 46;
const LOCAL_SIZE = 30;
const ZIP64_LOCATOR_SIZE = 20;
/** The extra field of the extended timestamp: the time of change in seconds since the epoch, UTC. */
const EXTENDED_TIME_ID = 0x5455;
const FLAG_ENCRYPTED = 0x0001;
const FLAG_UTF8 = 0x0800;
/** The folder flag of DOS in the external attributes. */
const DOS_FOLDER = 0x10;
/** The type bits of a Unix mode, and the type of each kind that the writer writes. */
const TYPE_BITS = 0o170000;
const UNIX_TYPES = { file: 0o100000, directory: 0o040000, symlink: 0o120000 } as const;
/** The program version 2.0 on Unix, for an entry with a Unix mode. */
const MADE_BY_UNIX = (3 << 8) | 20;

/** The characters of code page 437 for the bytes 0x80 to 0xff. The names of DOS programs use it. */
const CP437 =
  "ÇüéâäàåçêëèïîìÄÅÉæÆôöòûùÿÖÜ¢£¥₧ƒáíóúñÑªº¿⌐¬½¼¡«»░▒▓│┤╡╢╖╕╣║╗╝╜╛┐└┴┬├─┼╞╟╚╔╩╦╠═╬╧╨╤╥╙╘╒╓╫╪┘┌█▄▌▐▀αßΓπΣσµτΦΘΩδ∞φε∩≡±≥≤⌠⌡÷≈°∙·√ⁿ²■\u00a0";

const strictUtf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const looseUtf8 = new TextDecoder("utf-8", { ignoreBOM: true });

/**
 * This function gives the text of a name. With the UTF-8 flag, the bytes are UTF-8. Without it, they are UTF-8 when they
 * are valid UTF-8, because the `zip` program of Linux and macOS writes them so. Other bytes are code page 437.
 */
function nameOf(bytes: Uint8Array, flags: number): string {
  if ((flags & FLAG_UTF8) !== 0) return looseUtf8.decode(bytes);
  try {
    return strictUtf8.decode(bytes);
  } catch {
    return Array.from(bytes, (byte) => (byte < 0x80 ? String.fromCharCode(byte) : CP437[byte - 0x80])).join("");
  }
}

/** This function gives the kind of an entry from its name, its external attributes and its size. A slash does not make an entry with bytes a folder. */
function entryKind(name: string, external: number, size: number): ArchiveEntryKind {
  const type = (external >>> 16) & TYPE_BITS;
  if (type === UNIX_TYPES.symlink) return "symlink";
  if (type === UNIX_TYPES.directory || (type === 0 && (external & DOS_FOLDER) !== 0) || (size === 0 && name.endsWith("/"))) return "directory";
  return type === 0 || type === UNIX_TYPES.file ? "file" : "other";
}

/** The table of the CRC-32 of the polynomial 0xEDB88320. */
const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

/** The start value of an incremental CRC-32. */
const CRC_START = 0xffffffff;

/** This function adds `bytes` to the incremental CRC-32 `c`. The CRC-32 is `(c ^ 0xffffffff) >>> 0` at the end. */
function crcUpdate(c: number, bytes: Uint8Array): number {
  for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]!) & 0xff]! ^ (c >>> 8);
  return c;
}

/** This function gives the CRC-32 of `bytes`, as ZIP, gzip and PNG use it. */
export function crc32(bytes: Uint8Array): number {
  return (crcUpdate(CRC_START, bytes) ^ 0xffffffff) >>> 0;
}

/** A failed result of a read, a list or a stream. */
type Failure = { readonly ok: false; readonly error: ArchiveError };

/** This function gives a failed result. */
function fail(kind: ArchiveErrorKind, message: string, entry?: string): Failure {
  return { ok: false, error: entry === undefined ? { kind, message } : { kind, message, entry } };
}

/** This function gives the time of a DOS date and time, read as UTC, or `null` when the fields are not a valid time. */
function dosTime(date: number, time: number): Date | null {
  const year = 1980 + (date >>> 9);
  const month = (date >>> 5) & 0x0f;
  const day = date & 0x1f;
  const hour = time >>> 11;
  const minute = (time >>> 5) & 0x3f;
  const second = (time & 0x1f) * 2;
  if (month < 1 || month > 12 || day < 1 || hour > 23 || minute > 59 || second > 59) return null;
  const value = new Date(Date.UTC(year, month - 1, day, hour, minute, second));
  return value.getUTCDate() === day ? value : null;
}

/** This function gives the time of change of the extended timestamp field in `extra`, or `null`. */
function extendedTime(view: DataView, start: number, length: number): Date | null {
  let at = start;
  const end = start + length;
  while (at + 4 <= end) {
    const id = view.getUint16(at, true);
    const size = view.getUint16(at + 2, true);
    const body = at + 4;
    if (body + size > end) return null;
    if (id === EXTENDED_TIME_ID && size >= 5 && (view.getUint8(body) & 1) === 1) return new Date(view.getUint32(body + 1, true) * 1000);
    at = body + size;
  }
  return null;
}

/** This function gives the offset of the end record, or -1. The search starts at the end, past a comment of up to 65,535 bytes. */
function findEnd(view: DataView): number {
  const last = view.byteLength - END_SIZE;
  const first = Math.max(0, last - 0xffff);
  for (let at = last; at >= first; at--) {
    if (view.getUint32(at, true) === END_SIGNATURE && at + END_SIZE + view.getUint16(at + 20, true) === view.byteLength) return at;
  }
  return -1;
}

/**
 * This function reads the entries of the ZIP archive in `bytes`. It gives each entry in the order of the central
 * directory. It gives the entries of folders only with the option `folders`: the kind `directory` and no bytes.
 *
 * A name with the UTF-8 flag is read as UTF-8. Another name is read as UTF-8 when its bytes are valid UTF-8, else as code
 * page 437. The time comes from the extended timestamp field when the entry has one. Otherwise the function reads
 * the DOS time of the entry as UTC, because a DOS time has no time zone.
 */
export function readZipEntries(bytes: Uint8Array, limits: ArchiveOptions = {}): ArchiveResult {
  const entryLimit = limits.entryBytes ?? DEFAULT_ARCHIVE_LIMITS.entryBytes;
  const totalLimit = limits.totalBytes ?? DEFAULT_ARCHIVE_LIMITS.totalBytes;
  const directory = readDirectory(bytes, limits.entries ?? DEFAULT_ARCHIVE_LIMITS.entries);
  if (!directory.ok) return directory;
  const entries: ArchiveEntry[] = [];
  let total = 0;
  for (const step of centralRecords(directory)) {
    if (!step.ok) return step;
    const { record } = step;
    const refused = refuseRecord(record);
    if (refused !== null) return refused;
    if (isFolder(record) && limits.folders !== true) continue;
    const { name, size, crc, kind, mode } = record;
    if (size > entryLimit) return fail("limit", `The entry has ${size} bytes, more than the limit of ${entryLimit}.`, name);
    if (total + size > totalLimit) return fail("limit", `The entries have more than the limit of ${totalLimit} bytes.`, name);
    const located = entryData(directory, record);
    if (!located.ok) return located;
    const { data } = located;

    let content: Uint8Array;
    if (record.method === 0) {
      content = data.slice();
    } else {
      try {
        // One byte more than the size lets the reader see data that is too long, and it stops a zip bomb at that size.
        content = new Uint8Array(inflateRawSync(data, { maxOutputLength: size + 1 }));
      } catch (error) {
        if (error instanceof RangeError) return fail("size", `The entry inflates to more than its size of ${size} bytes.`, name);
        return fail("inflate", "The deflated data of the entry is not valid.", name);
      }
    }
    if (content.byteLength !== size) return fail("size", `The entry has ${content.byteLength} bytes, not its size of ${size} bytes.`, name);
    if (crc32(content) !== crc) return fail("crc", "The CRC-32 of the entry is not the CRC-32 of the central directory.", name);
    total += size;
    entries.push({ name, kind, mode, linkTarget: kind === "symlink" ? looseUtf8.decode(content) : null, bytes: content, modified: record.modified });
  }
  return { ok: true, entries };
}

/** The central directory of an archive, after the checks of its end record. */
interface Directory {
  readonly ok: true;
  readonly bytes: Uint8Array;
  readonly view: DataView;
  /** The offset of the end record. */
  readonly end: number;
  /** The count of central records. */
  readonly count: number;
  /** The offset of the first central record. */
  readonly start: number;
}

/** One record of the central directory, before the checks of its method and its size. */
interface CentralRecord {
  readonly name: string;
  readonly kind: ArchiveEntryKind;
  readonly mode: number | null;
  readonly flags: number;
  readonly method: number;
  readonly crc: number;
  readonly compressedSize: number;
  readonly size: number;
  readonly localOffset: number;
  readonly modified: Date | null;
}

/** This function reads and checks the end record of the archive in `bytes`. */
function readDirectory(bytes: Uint8Array, countLimit: number): Directory | Failure {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (bytes.byteLength < END_SIZE) return fail("not-zip", "The bytes are shorter than the end record of a ZIP archive.");
  const end = findEnd(view);
  if (end < 0) return fail("not-zip", "The bytes have no end record of a ZIP archive.");
  if (end >= ZIP64_LOCATOR_SIZE && view.getUint32(end - ZIP64_LOCATOR_SIZE, true) === ZIP64_LOCATOR_SIGNATURE) {
    return fail("zip64", "The archive has a ZIP64 end record. This reader does not read ZIP64.");
  }
  const disk = view.getUint16(end + 4, true);
  const centralDisk = view.getUint16(end + 6, true);
  const diskCount = view.getUint16(end + 8, true);
  const count = view.getUint16(end + 10, true);
  const centralSize = view.getUint32(end + 12, true);
  const centralOffset = view.getUint32(end + 16, true);
  if (count === 0xffff || centralSize === 0xffffffff || centralOffset === 0xffffffff) {
    return fail("zip64", "The end record has a field of ZIP64. This reader does not read ZIP64.");
  }
  if (disk !== 0 || centralDisk !== 0 || diskCount !== count) return fail("multi-disk", "The archive is on more than one disk.");
  if (count > countLimit) return fail("limit", `The archive has ${count} entries, more than the limit of ${countLimit}.`);
  if (centralOffset + centralSize > end) return fail("truncated", "The central directory goes past the end record.");
  // Some programs find the directory from its end, and others from its start. The two must find the same records
  if (centralOffset + centralSize < end) return fail("bad-record", "Other bytes are between the central directory and the end record.");
  const bad = checkRecords(view, centralOffset, end, count);
  if (bad !== null) return bad;
  return { ok: true, bytes, view, end, count, start: centralOffset };
}

/** This function gives the offset after the central record at `at`. */
function afterRecord(view: DataView, at: number): number {
  return at + CENTRAL_SIZE + view.getUint16(at + 28, true) + view.getUint16(at + 30, true) + view.getUint16(at + 32, true);
}

/**
 * This function checks that `count` records fill the central directory. Other programs read the records up to the end
 * of the directory and do not examine the count. Thus a count that is too small hides entries.
 */
function checkRecords(view: DataView, start: number, end: number, count: number): Failure | null {
  let at = start;
  for (let index = 0; index < count; index++) {
    if (at + CENTRAL_SIZE > end) return fail("truncated", `The central record ${index} goes past the central directory.`);
    if (view.getUint32(at, true) !== CENTRAL_SIGNATURE) return fail("bad-record", `The central record ${index} has a wrong signature.`);
    at = afterRecord(view, at);
    if (at > end) return fail("truncated", `The central record ${index} goes past the central directory.`);
  }
  return at === end ? null : fail("bad-record", `The central directory has more bytes than its ${count} records.`);
}

/**
 * This generator gives each record of the central directory in its order. After a failed step it gives no more steps.
 * It refuses a record with a field of ZIP64. `readDirectory` checked the place and the signature of each record.
 */
function* centralRecords(directory: Directory): Generator<{ readonly ok: true; readonly record: CentralRecord } | Failure> {
  const { bytes, view, count } = directory;
  let at = directory.start;
  for (let index = 0; index < count; index++) {
    const flags = view.getUint16(at + 8, true);
    const method = view.getUint16(at + 10, true);
    const time = view.getUint16(at + 12, true);
    const date = view.getUint16(at + 14, true);
    const crc = view.getUint32(at + 16, true);
    const compressedSize = view.getUint32(at + 20, true);
    const size = view.getUint32(at + 24, true);
    const nameLength = view.getUint16(at + 28, true);
    const extraLength = view.getUint16(at + 30, true);
    const external = view.getUint32(at + 38, true);
    const localOffset = view.getUint32(at + 42, true);
    const name = nameOf(bytes.subarray(at + CENTRAL_SIZE, at + CENTRAL_SIZE + nameLength), flags);
    // Some programs write the Unix mode under the name of another system, and other programs read it there
    const mode = external >>> 16 === 0 ? null : (external >>> 16) & 0o7777;
    const modified = extendedTime(view, at + CENTRAL_SIZE + nameLength, extraLength) ?? dosTime(date, time);
    at = afterRecord(view, at);
    if (compressedSize === 0xffffffff || size === 0xffffffff || localOffset === 0xffffffff) {
      return yield fail("zip64", "The entry has a field of ZIP64. This reader does not read ZIP64.", name);
    }
    yield { ok: true, record: { name, kind: entryKind(name, external, size), mode, flags, method, crc, compressedSize, size, localOffset, modified } };
  }
}

/** This function gives the error for an encrypted record or a record with an unknown method, or `null`. */
function refuseRecord(record: CentralRecord): Failure | null {
  if ((record.flags & FLAG_ENCRYPTED) !== 0) return fail("encrypted", "The entry is encrypted.", record.name);
  if (record.method !== 0 && record.method !== 8) {
    return fail("method", `The entry uses the method of compression ${record.method}. This reader reads only 0 and 8.`, record.name);
  }
  return null;
}

/** This function tells if the record is the entry of a folder: the kind of a folder and no bytes. */
function isFolder(record: CentralRecord): boolean {
  return record.kind === "directory" && record.size === 0;
}

/** This function finds the compressed data of a record after its local header. */
function entryData(directory: Directory, record: CentralRecord): { readonly ok: true; readonly data: Uint8Array } | Failure {
  const { bytes, view } = directory;
  const { name, localOffset, compressedSize } = record;
  if (record.method === 0 && compressedSize !== record.size) return fail("size", "The stored entry has two different sizes.", name);
  if (localOffset + LOCAL_SIZE > bytes.byteLength) return fail("truncated", "The local header goes past the end of the bytes.", name);
  if (view.getUint32(localOffset, true) !== LOCAL_SIGNATURE) return fail("bad-record", "The local header has a wrong signature.", name);
  const dataStart = localOffset + LOCAL_SIZE + view.getUint16(localOffset + 26, true) + view.getUint16(localOffset + 28, true);
  if (dataStart + compressedSize > bytes.byteLength) return fail("truncated", "The data of the entry goes past the end of the bytes.", name);
  return { ok: true, data: bytes.subarray(dataStart, dataStart + compressedSize) };
}

/** The record of one entry of an archive, from the central directory, without its bytes. */
export interface ZipEntryInfo {
  /** The path in the archive, with `/` separators. Join it to a folder only after a check of the entries with `findEscapes`. */
  readonly name: string;
  /** The kind. The target of a symbolic link is in its bytes, so this record does not have it. */
  readonly kind: ArchiveEntryKind;
  /** The permission bits, or `null` when the archive has no Unix mode for the entry. */
  readonly mode: number | null;
  /** The method: 0 (stored) or 8 (deflate). */
  readonly method: 0 | 8;
  /** The CRC-32 of the uncompressed bytes. */
  readonly crc: number;
  /** The size of the data in the archive. */
  readonly compressedSize: number;
  /** The uncompressed size. */
  readonly size: number;
  /** The offset of the local header of the entry in the archive. */
  readonly offset: number;
  /** The time of the last change of the file, or `null` when the archive has no valid time. */
  readonly modified: Date | null;
}

/** The result of a list: the records, or the error that stopped the list. */
export type ZipListResult = { readonly ok: true; readonly entries: readonly ZipEntryInfo[] } | { readonly ok: false; readonly error: ArchiveError };

/** This function gives the public record of a central record that passed `refuseRecord`. */
function entryInfo(record: CentralRecord): ZipEntryInfo {
  const { name, kind, mode, crc, compressedSize, size, localOffset, modified } = record;
  return { name, kind, mode, method: record.method === 0 ? 0 : 8, crc, compressedSize, size, offset: localOffset, modified };
}

/**
 * This function gives the record of each entry of the ZIP archive in `bytes`, in the order of the central directory. It
 * inflates no data and reads no local header. It gives the folder entries only with the option `folders`.
 *
 * The function refuses the same archives as `readZipEntries`, and it applies only the limit `entries`. The names and the
 * times are the same as the names and the times of `readZipEntries`.
 */
export function listZipEntries(bytes: Uint8Array, limits: Pick<ArchiveOptions, "entries" | "folders"> = {}): ZipListResult {
  const directory = readDirectory(bytes, limits.entries ?? DEFAULT_ARCHIVE_LIMITS.entries);
  if (!directory.ok) return directory;
  const entries: ZipEntryInfo[] = [];
  for (const step of centralRecords(directory)) {
    if (!step.ok) return step;
    const refused = refuseRecord(step.record);
    if (refused !== null) return refused;
    if (!isFolder(step.record) || limits.folders === true) entries.push(entryInfo(step.record));
  }
  return { ok: true, entries };
}

/** The limits of one stream. Each limit counts uncompressed bytes. */
export interface ZipStreamLimits {
  /** The largest uncompressed size of the entry. The default is `DEFAULT_ZIP_STREAM_LIMITS.entryBytes`. */
  readonly entryBytes?: number | undefined;
  /** The largest count of entries in the central directory. The default is `DEFAULT_ZIP_STREAM_LIMITS.entries`. */
  readonly entries?: number | undefined;
}

/** The default limits of a stream: 2 GiB for the entry, and 65,535 entries. A stream keeps only one chunk in memory. */
export const DEFAULT_ZIP_STREAM_LIMITS: { readonly entryBytes: number; readonly entries: number } = Object.freeze({
  entryBytes: 2 * 1024 * 1024 * 1024,
  entries: 0xffff,
});

/** The error of a stream when the archive has no file of the name. */
export interface ZipMissingEntry {
  readonly kind: "missing";
  /** The cause, in one sentence. */
  readonly message: string;
  /** The name that the archive does not have. */
  readonly entry: string;
}

/**
 * The result of the start of a stream: the record and the chunks of the entry, or the error that stopped the start.
 * The iterator of `chunks` throws an `ArchiveStreamError` when the data of the entry is not valid.
 */
export type ZipStreamResult =
  | { readonly ok: true; readonly entry: ZipEntryInfo; readonly chunks: AsyncIterable<Uint8Array> }
  | { readonly ok: false; readonly error: ArchiveError | ZipMissingEntry };

/** The error that the iterator of `chunks` throws. Its field `error` has the kind `inflate`, `size` or `crc`. */
export class ArchiveStreamError extends Error {
  /** The typed error of the stream. */
  readonly error: ArchiveError;

  constructor(error: ArchiveError) {
    super(error.message);
    this.name = "ArchiveStreamError";
    this.error = error;
  }
}

/** The size of each chunk of a stored entry, and of each part of the deflated data that goes into the inflater. */
const STREAM_CHUNK = 64 * 1024;
const INFLATE_INPUT = 16 * 1024;

/**
 * This function starts a stream of the uncompressed bytes of the file `name` of the ZIP archive in `bytes`. The stream
 * inflates one part at a time, thus memory does not hold the whole entry.
 *
 * The function checks the archive and the record of the entry before the stream starts. It does not throw on bad input.
 * It gives a typed error, or the kind `missing` when no file has the name. It takes the first file of the name in the
 * order of the central directory.
 *
 * The iterator of `chunks` checks the size and the CRC-32 of the entry incrementally. When a check fails, it throws an
 * `ArchiveStreamError`. Thus the caller gets the bytes before the checks end. Use the data only after the loop ends
 * without an error. A `break` from the loop stops the inflater and releases it. Each loop over `chunks` starts a new stream.
 */
export function streamZipEntry(bytes: Uint8Array, name: string, limits: ZipStreamLimits = {}): ZipStreamResult {
  const entryLimit = limits.entryBytes ?? DEFAULT_ZIP_STREAM_LIMITS.entryBytes;
  const directory = readDirectory(bytes, limits.entries ?? DEFAULT_ZIP_STREAM_LIMITS.entries);
  if (!directory.ok) return directory;
  let found: CentralRecord | undefined;
  for (const step of centralRecords(directory)) {
    if (!step.ok) return step;
    if (step.record.name === name && !isFolder(step.record)) {
      found = step.record;
      break;
    }
  }
  if (found === undefined) return { ok: false, error: { kind: "missing", message: "The archive has no file of the name.", entry: name } };
  const record = found;
  const refused = refuseRecord(record);
  if (refused !== null) return refused;
  if (record.size > entryLimit) return fail("limit", `The entry has ${record.size} bytes, more than the limit of ${entryLimit}.`, name);
  const located = entryData(directory, record);
  if (!located.ok) return located;
  const { data } = located;
  return { ok: true, entry: entryInfo(record), chunks: { [Symbol.asyncIterator]: () => entryChunks(data, record) } };
}

/** This generator gives the parts of `data` of at most `size` bytes. Each part is a view, not a copy. */
function* parts(data: Uint8Array, size: number): Generator<Uint8Array> {
  for (let at = 0; at < data.byteLength; at += size) yield data.subarray(at, at + size);
}

/** This function gives the error of a stream for the entry of `record`. */
function streamError(kind: ArchiveErrorKind, message: string, record: CentralRecord): ArchiveStreamError {
  return new ArchiveStreamError({ kind, message, entry: record.name });
}

/** This generator gives the uncompressed chunks of the entry, and it checks the size and the CRC-32 at the end. */
async function* entryChunks(data: Uint8Array, record: CentralRecord): AsyncGenerator<Uint8Array, void, undefined> {
  const { size } = record;
  let crc = CRC_START;
  let count = 0;
  if (record.method === 0) {
    for (const part of parts(data, STREAM_CHUNK)) {
      const chunk = part.slice();
      crc = crcUpdate(crc, chunk);
      count += chunk.byteLength;
      yield chunk;
      // The event loop gets one turn after each chunk. Thus a large stored entry does not block the timers and the I/O.
      await turn();
    }
  } else {
    const inflater = createInflateRaw();
    const source = Readable.from(parts(data, INFLATE_INPUT), { objectMode: false });
    source.pipe(inflater);
    try {
      for await (const out of inflater as AsyncIterable<Buffer>) {
        const chunk = new Uint8Array(out.buffer, out.byteOffset, out.byteLength);
        // The check before the yield stops a zip bomb at the size of its central record.
        if (count + chunk.byteLength > size) throw streamError("size", `The entry inflates to more than its size of ${size} bytes.`, record);
        crc = crcUpdate(crc, chunk);
        count += chunk.byteLength;
        yield chunk;
      }
    } catch (error) {
      if (error instanceof ArchiveStreamError) throw error;
      throw streamError("inflate", "The deflated data of the entry is not valid.", record);
    } finally {
      source.unpipe(inflater);
      source.destroy();
      inflater.destroy();
    }
  }
  if (count !== size) throw streamError("size", `The entry has ${count} bytes, not its size of ${size} bytes.`, record);
  if (((crc ^ 0xffffffff) >>> 0) !== record.crc) throw streamError("crc", "The CRC-32 of the entry is not the CRC-32 of the central directory.", record);
}

/** One entry for the writer. */
export interface ZipWriteEntry {
  /** The path in the archive, with `/` separators. The writer writes it in UTF-8 with the UTF-8 flag. */
  readonly name: string;
  /** The kind. The bytes of a symbolic link are its target. The name of a folder ends with `/`. Default: `directory` for such a name with no bytes, else `file`. */
  readonly kind?: ArchiveEntryKind;
  /** The permission bits. Default: `null`, and the archive has no Unix mode for a file or a folder. */
  readonly mode?: number | null;
  /** The uncompressed bytes of the file. */
  readonly bytes: Uint8Array;
  /** The time of the last change of the file. Default: `null`, and the reader gives `null` for the entry. */
  readonly modified?: Date | null;
  /** The method: 8 (deflate) or 0 (stored). Default: 8. */
  readonly method?: 0 | 8;
}

/** The largest count of entries and the largest size of an archive without ZIP64. */
const MAX_ENTRIES = 0xffff;
const MAX_SIZE = 0xffffffff;

/** This function gives the DOS date and time of a time in UTC. A time out of the years 1980 to 2107 gives 0 and 0. */
function dosFields(time: Date): { readonly date: number; readonly time: number } {
  const year = time.getUTCFullYear();
  if (year < 1980 || year > 2107) return { date: 0, time: 0 };
  const date = ((year - 1980) << 9) | ((time.getUTCMonth() + 1) << 5) | time.getUTCDate();
  return { date, time: (time.getUTCHours() << 11) | (time.getUTCMinutes() << 5) | (time.getUTCSeconds() >>> 1) };
}

/** This function gives the external attributes of an entry: its Unix type and mode. A file or a folder with no mode has 0. */
function externalOf(entry: ZipWriteEntry): number {
  const kind = entry.kind ?? (entry.name.endsWith("/") && entry.bytes.length === 0 ? "directory" : "file");
  if (kind === "other") throw new RangeError(`The entry "${entry.name}" is a special file, which the writer does not write.`);
  if (kind === "directory" && (!entry.name.endsWith("/") || entry.bytes.length > 0)) throw new RangeError(`The folder "${entry.name}" has bytes, or its name does not end with "/".`);
  const mode = entry.mode ?? (kind === "symlink" ? 0o777 : null);
  if (mode === null) return 0;
  if (!Number.isInteger(mode) || mode < 0 || mode > 0o7777) throw new RangeError(`The mode of the entry "${entry.name}" is ${mode}, not permission bits.`);
  return (((UNIX_TYPES[kind] | mode) << 16) | (kind === "directory" ? DOS_FOLDER : 0)) >>> 0;
}

/**
 * This function writes a ZIP archive of the entries, in their order. `readZipEntries` reads each entry back with its
 * name, its kind, its mode and its bytes. A time of change has an extended timestamp field, thus the reader gives it to
 * the second. The same entries give the same bytes with the same version of zlib.
 *
 * @throws RangeError when the archive needs ZIP64: more than 65,535 entries or more than 4 GiB. The function also throws
 * for a time before 1970 or after 2106, and for a method other than 0 or 8. It throws for a mode that is not permission
 * bits and for the kind `other`. A folder with bytes, or with no `/` at the end of its name, is an error too.
 */
export function writeZipEntries(entries: readonly ZipWriteEntry[]): Uint8Array {
  if (entries.length > MAX_ENTRIES) throw new RangeError(`The archive has ${entries.length} entries, and a ZIP archive without ZIP64 has at most ${MAX_ENTRIES}.`);
  const encoder = new TextEncoder();
  const locals: Uint8Array[] = [];
  const centrals: Uint8Array[] = [];
  let offset = 0;
  for (const entry of entries) {
    const method = entry.method ?? 8;
    if (method !== 0 && method !== 8) throw new RangeError(`The method of the entry "${entry.name}" is ${String(method)}, not 0 or 8.`);
    const external = externalOf(entry);
    const name = encoder.encode(entry.name);
    const data = method === 8 ? new Uint8Array(deflateRawSync(entry.bytes)) : entry.bytes;
    const modified = entry.modified ?? null;
    const seconds = modified === null ? undefined : Math.floor(modified.getTime() / 1000);
    if (seconds !== undefined && !(seconds >= 0 && seconds <= MAX_SIZE)) throw new RangeError(`The time of the entry "${entry.name}" is not in the years 1970 to 2106.`);
    const dos = modified === null ? { date: 0, time: 0 } : dosFields(modified);
    const extra = new Uint8Array(seconds === undefined ? 0 : 9);
    if (seconds !== undefined) {
      const e = new DataView(extra.buffer);
      e.setUint16(0, EXTENDED_TIME_ID, true);
      e.setUint16(2, 5, true);
      e.setUint8(4, 1);
      e.setUint32(5, seconds, true);
    }
    const crc = crc32(entry.bytes);
    const local = new Uint8Array(LOCAL_SIZE + name.length + extra.length + data.length);
    const l = new DataView(local.buffer);
    l.setUint32(0, LOCAL_SIGNATURE, true);
    l.setUint16(4, 20, true);
    l.setUint16(6, FLAG_UTF8, true);
    l.setUint16(8, method, true);
    l.setUint16(10, dos.time, true);
    l.setUint16(12, dos.date, true);
    l.setUint32(14, crc, true);
    l.setUint32(18, data.length, true);
    l.setUint32(22, entry.bytes.length, true);
    l.setUint16(26, name.length, true);
    l.setUint16(28, extra.length, true);
    local.set(name, LOCAL_SIZE);
    local.set(extra, LOCAL_SIZE + name.length);
    local.set(data, LOCAL_SIZE + name.length + extra.length);
    const central = new Uint8Array(CENTRAL_SIZE + name.length + extra.length);
    const c = new DataView(central.buffer);
    c.setUint32(0, CENTRAL_SIGNATURE, true);
    c.setUint16(4, external === 0 ? 20 : MADE_BY_UNIX, true);
    c.setUint16(6, 20, true);
    c.setUint16(8, FLAG_UTF8, true);
    c.setUint16(10, method, true);
    c.setUint16(12, dos.time, true);
    c.setUint16(14, dos.date, true);
    c.setUint32(16, crc, true);
    c.setUint32(20, data.length, true);
    c.setUint32(24, entry.bytes.length, true);
    c.setUint16(28, name.length, true);
    c.setUint16(30, extra.length, true);
    c.setUint32(38, external, true);
    c.setUint32(42, offset, true);
    central.set(name, CENTRAL_SIZE);
    central.set(extra, CENTRAL_SIZE + name.length);
    locals.push(local);
    centrals.push(central);
    offset += local.length;
    if (offset > MAX_SIZE) throw new RangeError(`The archive is larger than 4 GiB, and a ZIP archive without ZIP64 is at most ${MAX_SIZE} bytes.`);
  }
  const directory = centrals.reduce((sum, part) => sum + part.length, 0);
  if (offset + directory > MAX_SIZE) throw new RangeError(`The archive is larger than 4 GiB, and a ZIP archive without ZIP64 is at most ${MAX_SIZE} bytes.`);
  const out = new Uint8Array(offset + directory + END_SIZE);
  let at = 0;
  for (const part of [...locals, ...centrals]) {
    out.set(part, at);
    at += part.length;
  }
  const end = new DataView(out.buffer, at);
  end.setUint32(0, END_SIGNATURE, true);
  end.setUint16(8, entries.length, true);
  end.setUint16(10, entries.length, true);
  end.setUint32(12, directory, true);
  end.setUint32(16, offset, true);
  return out;
}
