/**
 * Archives: the entries of a ZIP archive from its bytes or from a file, and a ZIP archive from its entries, with `node:` modules only.
 *
 * The reader reads the central directory, and then the data of each entry at its local header. It copies a stored
 * entry (method 0) and inflates a deflated entry (method 8). It checks the CRC-32 and the size of each entry.
 *
 * The reader does not throw on bad input. It gives a typed error. Limits on the size of each entry, on the whole archive
 * and on the count of entries stop an archive that expands too much (a zip bomb). The reader reads ZIP64. It refuses
 * archives on more than one disk, encrypted entries and the other methods of compression.
 *
 * An entry has a name, a kind, a mode, its bytes and its time of change. The reader does not check the names. For a write
 * to a folder, `findEscapes` decides if a set of entries stays inside the folder.
 *
 * Programs do not agree on each archive. An archive can hide an entry from a reader that another program extracts. The
 * reader thus refuses an archive with a central directory that does not fill the bytes before the end record. It also refuses two
 * files of one name, two entries in the same bytes, and a local header with another name than its central record.
 *
 * For a large entry, `listZipEntries` gives the records without their bytes. `streamZipEntry` gives the bytes of one
 * entry as chunks, with `node:zlib` and `node:stream`, and keeps only one chunk in memory. For a large archive,
 * `listZipEntriesFrom` and `streamZipEntryFrom` do the same with a source that is not in memory, for example a file handle.
 *
 * `listTarEntries` gives the headers of a tar or tar.gz archive. It reads a stream and skips the bodies.
 */

import { setImmediate as turn } from "node:timers/promises";
import { createInflateRaw, inflateRawSync } from "node:zlib";
import { Crc32, crc32 } from "./crc32.ts";
import { limitOf } from "./limits.ts";
import { perform, runAsync, runSync } from "./steps.ts";
import {
  CENTRAL_SIGNATURE,
  CENTRAL_SIZE,
  DOS_FOLDER,
  END_SIGNATURE,
  END_SIZE,
  EXTENDED_TIME_ID,
  FLAG_ENCRYPTED,
  FLAG_UTF8,
  LOCAL_SIGNATURE,
  LOCAL_SIZE,
  MAX16,
  MAX32,
  TYPE_BITS,
  UNIX_TYPES,
  ZIP64_END_SIGNATURE,
  ZIP64_END_SIZE,
  ZIP64_ID,
  ZIP64_LOCATOR_SIGNATURE,
  ZIP64_LOCATOR_SIZE,
  type ArchiveEntryKind,
} from "./zip-records.ts";
import { readRange, ShortRead, type ZipSource } from "./zip-source.ts";
import { throughTransform } from "./zip-transform.ts";

export { crc32 } from "./crc32.ts";
export type { ArchiveEntryKind } from "./zip-records.ts";
export { zipFileSource, type ZipSource } from "./zip-source.ts";
export { writeZipChunks, writeZipEntries, type ZipChunksEntry, type ZipWriteEntry, type ZipWriteFields, type ZipWriteOptions } from "./zip-write.ts";
export { ESCAPE_REASONS, findEscapes, type ArchiveEscape, type EscapeEntry, type EscapeReason } from "./archive-escape.ts";
export type { AbortOptions } from "./abort.ts";
export { DEFAULT_TAR_LIMITS, TAR_ERROR_KINDS, listTarEntries, type TarEntryInfo, type TarEntryKind, type TarError, type TarErrorKind, type TarLimits, type TarListResult } from "./tar.ts";

/** One entry of an archive. */
export interface ArchiveEntry {
  /**
   * The path as the archive has it. The separator of ZIP is `/`. Some programs of Windows write a `\`, and the reader does not change it.
   * Join the path to a folder only after a check of the entries with `findEscapes`, which reads both as separators.
   */
  readonly name: string;
  /** The kind. The bytes of a symbolic link are its target: do not write them as a file. */
  readonly kind: ArchiveEntryKind;
  /** The permission bits, or `null` when the archive has no Unix mode for the entry. */
  readonly mode: number | null;
  /** The target of a symbolic link, as the archive has it. `null` for the other kinds. */
  readonly linkTarget: string | null;
  /** The uncompressed bytes of the file. They are a copy, so a change of them does not change the archive. */
  readonly bytes: Uint8Array<ArrayBuffer>;
  /** The time of the last change of the file, or `null` when the archive has no valid time. */
  readonly modified: Date | null;
}

/** The limits of one read. Each limit counts uncompressed bytes. A limit that is less than 0 or not a number is a `RangeError`. */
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
 * - `bad-record`: a record has a wrong signature or a wrong field, or the central directory does not have the size of its records. It is
 *   also the kind for two files of one name and for two entries in the same bytes. A local header with another name has this kind too.
 * - `zip64`: a field tells that its value is in a ZIP64 record, and that record is not there or is not valid.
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
  /** The error of `node:zlib`, for the kinds `inflate` and `size` when the inflater stopped. */
  readonly cause?: unknown;
}

/** The result of a read: the entries, or the error that stopped the read. */
export type ArchiveResult = { readonly ok: true; readonly entries: readonly ArchiveEntry[] } | { readonly ok: false; readonly error: ArchiveError };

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

/** A failed result of a read, a list or a stream. */
type Failure = { readonly ok: false; readonly error: ArchiveError };

/** This function gives a failed result. A `cause` is the error of `node:zlib`. */
function fail(kind: ArchiveErrorKind, message: string, entry?: string, cause?: unknown): Failure {
  return { ok: false, error: { kind, message, ...(entry === undefined ? {} : { entry }), ...(cause === undefined ? {} : { cause }) } };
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

/** One extra field of a record: its id, and the place of its bytes in the view. */
interface ExtraField {
  readonly id: number;
  readonly at: number;
  readonly size: number;
}

/** This generator gives the extra fields in the `length` bytes at `start`. It stops before a field that goes past them. */
function* extraFields(view: DataView, start: number, length: number): Generator<ExtraField> {
  const end = start + length;
  for (let at = start; at + 4 <= end; ) {
    const field = { id: view.getUint16(at, true), at: at + 4, size: view.getUint16(at + 2, true) };
    at = field.at + field.size;
    if (at > end) return;
    yield field;
  }
}

/** This function gives the time of change of the extended timestamp field, or `null`. The field is a signed number, so it also has the times before 1970. */
function extendedTime(view: DataView, fields: Iterable<ExtraField>): Date | null {
  for (const { id, at, size } of fields) {
    if (id === EXTENDED_TIME_ID && size >= 5 && (view.getUint8(at) & 1) === 1) return new Date(view.getInt32(at + 1, true) * 1000);
  }
  return null;
}

/** This function gives the integer of a field of 64 bits. Above 2 ** 53 it is not exact, and then it is larger than each archive. */
function wideAt(view: DataView, at: number): number {
  return Number(view.getBigUint64(at, true));
}

/**
 * This function gives the sizes and the offset of a central record. For each value of 32 bits that has its largest value, the ZIP64 field has the true
 * value, in the order of `values`. The result is `null` when the field is not there, is too short, or has a value above 2 ** 53.
 */
function wideValues(view: DataView, fields: Iterable<ExtraField>, values: readonly number[]): number[] | null {
  if (!values.includes(MAX32)) return [...values];
  for (const { id, at, size } of fields) {
    if (id !== ZIP64_ID) continue;
    let next = at;
    const wide = values.map((value) => {
      if (value !== MAX32) return value;
      next += 8;
      return next > at + size ? Number.NaN : wideAt(view, next - 8);
    });
    return wide.every(Number.isSafeInteger) ? wide : null;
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
 * It refuses an entry with 4 GiB or more of deflate data, also with a higher limit. Use `streamZipEntry` for such an entry.
 * It gives an error for a bad archive. It throws a `RangeError` only for a limit that is less than 0 or not a number.
 *
 * A name with the UTF-8 flag is read as UTF-8. Another name is read as UTF-8 when its bytes are valid UTF-8, else as code
 * page 437. The time comes from the extended timestamp field when the entry has one. Otherwise the function reads
 * the DOS time of the entry as UTC, because a DOS time has no time zone.
 */
export function readZipEntries(bytes: Uint8Array, limits: ArchiveOptions = {}): ArchiveResult {
  const entryLimit = limitOf("entryBytes", limits.entryBytes, DEFAULT_ARCHIVE_LIMITS.entryBytes);
  const totalLimit = limitOf("totalBytes", limits.totalBytes, DEFAULT_ARCHIVE_LIMITS.totalBytes);
  const directory = fromBytes(bytes, readRecords(bytes.byteLength, limitOf("entries", limits.entries, DEFAULT_ARCHIVE_LIMITS.entries)));
  if (!directory.ok) return directory;
  const entries: ArchiveEntry[] = [];
  let total = 0;
  for (const record of directory.records) {
    const refused = refuseRecord(record);
    if (refused !== null) return refused;
    if (isFolder(record) && limits.folders !== true) continue;
    const { name, size, crc, kind, mode } = record;
    if (size > entryLimit) return fail("limit", `The entry has ${size} bytes, more than the limit of ${entryLimit}.`, name);
    if (total + size > totalLimit) return fail("limit", `The entries have more than the limit of ${totalLimit} bytes.`, name);
    // One call of zlib takes a length of 32 bits, and it reads only a part of longer data with no error
    if (record.method === 8 && record.compressedSize > MAX32) return fail("limit", `The deflate data of the entry has ${record.compressedSize} bytes. Use streamZipEntry for 4 GiB or more.`, name);
    const located = fromBytes(bytes, locateData(record, bytes.byteLength));
    if (!located.ok) return located;
    const data = bytes.subarray(located.start, located.start + record.compressedSize);

    let content: Uint8Array<ArrayBuffer>;
    if (record.method === 0) {
      // The method `slice` of a `Buffer` gives a view of the archive, and this constructor always copies
      content = new Uint8Array(data);
    } else {
      try {
        // One byte more than the size lets the reader see data that is too long, and it stops a zip bomb at that size.
        content = new Uint8Array(inflateRawSync(data, { maxOutputLength: size + 1 }));
      } catch (error) {
        if (error instanceof RangeError) return fail("size", `The entry inflates to more than its size of ${size} bytes.`, name, error);
        return fail("inflate", "The deflated data of the entry is not valid.", name, error);
      }
    }
    if (content.byteLength !== size) return fail("size", `The entry has ${content.byteLength} bytes, not its size of ${size} bytes.`, name);
    if (crc32(content) !== crc) return fail("crc", "The CRC-32 of the entry is not the CRC-32 of the central directory.", name);
    total += size;
    entries.push({ name, kind, mode, linkTarget: kind === "symlink" ? looseUtf8.decode(content) : null, bytes: content, modified: record.modified });
  }
  return { ok: true, entries };
}

/** A range of the bytes of the archive. The steps of the reader yield each range that they need, and get its bytes. */
interface ByteRange {
  readonly offset: number;
  readonly length: number;
}

/** The steps of the reader. The archive in memory and a source have the same steps, so they give the same result. */
type Steps<T> = Generator<ByteRange, T, unknown>;

/** This step gives the view of a range. Each caller first checks that the range is inside the archive. */
function* viewAt(offset: number, length: number): Steps<DataView> {
  const bytes = yield* perform<ByteRange, Uint8Array>({ offset, length });
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

/** This function does the steps with the bytes of an archive in memory. */
function fromBytes<T>(bytes: Uint8Array, steps: Steps<T>): T {
  return runSync(steps, ({ offset, length }) => bytes.subarray(offset, offset + length));
}

/** This function does the steps with a source. A source that ends too early gives the error `truncated`. */
async function fromSource<T>(source: ZipSource, steps: Steps<T>): Promise<T | Failure> {
  try {
    return await runAsync(steps, ({ offset, length }) => readRange(source, offset, length));
  } catch (error) {
    if (error instanceof ShortRead) return fail("truncated", error.message);
    throw error;
  }
}

/** The central directory of an archive, after the checks of its end record. */
interface Directory {
  readonly ok: true;
  /** The offset of the directory in the archive. The data of the entries ends before it. */
  readonly offset: number;
  /** The bytes of the central records. */
  readonly view: DataView;
  /** The count of central records. */
  readonly count: number;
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
  /** The offset of the local header. */
  readonly offset: number;
  readonly modified: Date | null;
  /** The size of the name in the archive. */
  readonly nameSize: number;
}

/** A central record with the offset where its data must end: the next local header, or the central directory. */
interface PlacedRecord extends CentralRecord {
  readonly border: number;
}

/** The largest central directory that the reader takes from a source with the default limit of entries: 256 MiB. */
const DIRECTORY_LIMIT = 256 * 1024 * 1024;

/**
 * This function gives the largest central directory for a limit of `entries`, because the reader copies the directory of a source into
 * memory. A higher limit of entries gives 4 KiB more for each entry. An archive in memory needs no such limit.
 */
const directoryLimitOf = (entries: number): number => Math.max(DIRECTORY_LIMIT, entries * 4096);

/** The place of the central directory from the end records. */
interface DirectoryPlace {
  readonly count: number;
  readonly size: number;
  readonly offset: number;
  /** The offset of the record after the directory. */
  readonly end: number;
}

/** This step gives the place of the central directory from the ZIP64 end record, or `null` when the archive has no locator of one. `end` is the offset of the end record. */
function* wideEnd(end: number): Steps<DirectoryPlace | Failure | null> {
  const locatorAt = end - ZIP64_LOCATOR_SIZE;
  if (locatorAt < 0) return null;
  const locator = yield* viewAt(locatorAt, ZIP64_LOCATOR_SIZE);
  if (locator.getUint32(0, true) !== ZIP64_LOCATOR_SIGNATURE) return null;
  const at = wideAt(locator, 8);
  const invalid = fail("zip64", "The ZIP64 end record is not at the place that its locator names.");
  if (at + ZIP64_END_SIZE > locatorAt) return invalid;
  const record = yield* viewAt(at, ZIP64_END_SIZE);
  // The record can have more fields at its end, but no other bytes are between it and the locator
  if (record.getUint32(0, true) !== ZIP64_END_SIGNATURE || at + 12 + wideAt(record, 4) !== locatorAt) return invalid;
  const count = wideAt(record, 32);
  const oneDisk = locator.getUint32(4, true) === 0 && locator.getUint32(16, true) <= 1 && record.getUint32(16, true) === 0 && record.getUint32(20, true) === 0;
  if (!oneDisk || wideAt(record, 24) !== count) return fail("multi-disk", "The archive is on more than one disk.");
  return { count, size: wideAt(record, 40), offset: wideAt(record, 48), end: at };
}

/** These steps read and check the end records and the central directory of an archive of `size` bytes. The limits are for the count of the entries and for the bytes of the directory. */
function* readDirectory(size: number, countLimit: number, byteLimit = Infinity): Steps<Directory | Failure> {
  if (size < END_SIZE) return fail("not-zip", "The bytes are shorter than the end record of a ZIP archive.");
  const tailAt = Math.max(0, size - END_SIZE - MAX16);
  const tail = yield* viewAt(tailAt, size - tailAt);
  const at = findEnd(tail);
  if (at < 0) return fail("not-zip", "The bytes have no end record of a ZIP archive.");
  const disk = tail.getUint16(at + 4, true);
  const centralDisk = tail.getUint16(at + 6, true);
  const diskCount = tail.getUint16(at + 8, true);
  const own: DirectoryPlace = { count: tail.getUint16(at + 10, true), size: tail.getUint32(at + 12, true), offset: tail.getUint32(at + 16, true), end: tailAt + at };
  const wide = yield* wideEnd(own.end);
  if (wide !== null && "ok" in wide) return wide;
  if (wide === null) {
    if (disk !== 0 || centralDisk !== 0 || diskCount !== own.count) return fail("multi-disk", "The archive is on more than one disk.");
    // A count of 65,535 can be the true count, but a directory at 4 GiB needs the ZIP64 records
    if (own.size === MAX32 || own.offset === MAX32) return fail("zip64", "The end record has a field of ZIP64, and the archive has no ZIP64 end record.");
  } else {
    // Some programs read only the end record, and others read the ZIP64 record. The two must find the same entries
    const agrees = (value: number, max: number, other: number): boolean => value === max || value === other;
    const same = agrees(disk, MAX16, 0) && agrees(centralDisk, MAX16, 0) && agrees(diskCount, MAX16, wide.count) && agrees(own.count, MAX16, wide.count);
    if (!same || !agrees(own.size, MAX32, wide.size) || !agrees(own.offset, MAX32, wide.offset)) return fail("bad-record", "The two end records have different values.");
  }
  const place = wide ?? own;
  if (place.count > countLimit) return fail("limit", `The archive has ${place.count} entries, more than the limit of ${countLimit}.`);
  if (place.offset + place.size > place.end) return fail("truncated", "The central directory goes past the end record.");
  // Some programs find the directory from its end, and others from its start. The two must find the same records
  if (place.offset + place.size < place.end) return fail("bad-record", "The central directory does not end at the end record. The archive has other bytes before its first entry or after its directory.");
  if (place.size > byteLimit) return fail("limit", `The central directory has ${place.size} bytes, more than the limit of ${byteLimit}.`);
  const view = yield* viewAt(place.offset, place.size);
  return checkRecords(view, place.count) ?? { ok: true, offset: place.offset, view, count: place.count };
}

/** These steps give all the records of the central directory of an archive of `size` bytes, after the checks of the full set. */
function* readRecords(size: number, countLimit: number, byteLimit?: number): Steps<{ readonly ok: true; readonly records: readonly PlacedRecord[] } | Failure> {
  const directory = yield* readDirectory(size, countLimit, byteLimit);
  if (!directory.ok) return directory;
  const records: CentralRecord[] = [];
  for (const step of centralRecords(directory)) {
    if (!step.ok) return step;
    records.push(step.record);
  }
  return sharedName(records) ?? placeRecords(records, directory.offset, size);
}

/**
 * This function gives the error for two entries of one name, or `null`. One program extracts the first entry and another program the last
 * one, so a check of one of them protects nothing. Two folders of one name are the same folder.
 */
function sharedName(records: readonly CentralRecord[]): Failure | null {
  const folders = new Map<string, boolean>();
  for (const record of records) {
    const folder = isFolder(record);
    if (folders.has(record.name) && !(folder && folders.get(record.name) === true)) {
      return fail("bad-record", "The archive has two entries of this name. Programs do not agree on the one that they extract.", record.name);
    }
    folders.set(record.name, folder);
  }
  return null;
}

/**
 * This function adds to each record the offset where its data must end. It refuses a record that goes into the next one: with such
 * records, a small archive inflates the same bytes many times (a zip bomb with no nested archive). `locateData` examines the exact end.
 */
function placeRecords(records: readonly CentralRecord[], directoryAt: number, size: number): { readonly ok: true; readonly records: readonly PlacedRecord[] } | Failure {
  const offsets = records.map(({ offset }) => offset).sort((a, b) => a - b);
  const borders = new Map<number, number>();
  offsets.forEach((offset, index) => {
    const next = offsets[index + 1] ?? size;
    borders.set(offset, borders.has(offset) ? offset : offset < directoryAt ? Math.min(next, directoryAt) : next);
  });
  const placed: PlacedRecord[] = [];
  for (const record of records) {
    const border = borders.get(record.offset)!;
    const end = record.offset + LOCAL_SIZE + record.nameSize + record.compressedSize;
    // An end after the archive is the error `truncated` of `locateData`
    if (end > border && end <= size) return fail("bad-record", OVERLAP, record.name);
    placed.push({ ...record, border });
  }
  return { ok: true, records: placed };
}

/** The message for two entries in the same bytes. */
const OVERLAP = "The entry has bytes that are also in another entry or in the central directory.";

/** This function gives the offset after the central record at `at`. */
function afterRecord(view: DataView, at: number): number {
  return at + CENTRAL_SIZE + view.getUint16(at + 28, true) + view.getUint16(at + 30, true) + view.getUint16(at + 32, true);
}

/**
 * This function checks that `count` records fill the central directory. Other programs read the records up to the end
 * of the directory and do not examine the count. Thus a count that is too small hides entries.
 */
function checkRecords(view: DataView, count: number): Failure | null {
  const end = view.byteLength;
  let at = 0;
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
 * It refuses a record whose ZIP64 field is not valid. `readDirectory` checked the place and the signature of each record.
 */
function* centralRecords(directory: Directory): Generator<{ readonly ok: true; readonly record: CentralRecord } | Failure> {
  const { view, count } = directory;
  let at = 0;
  for (let index = 0; index < count; index++) {
    const flags = view.getUint16(at + 8, true);
    const method = view.getUint16(at + 10, true);
    const time = view.getUint16(at + 12, true);
    const date = view.getUint16(at + 14, true);
    const crc = view.getUint32(at + 16, true);
    const nameLength = view.getUint16(at + 28, true);
    const external = view.getUint32(at + 38, true);
    const name = nameOf(new Uint8Array(view.buffer, view.byteOffset + at + CENTRAL_SIZE, nameLength), flags);
    const fields = [...extraFields(view, at + CENTRAL_SIZE + nameLength, view.getUint16(at + 30, true))];
    // The order of the values in the ZIP64 field: the size, the compressed size, the offset of the local header
    const wide = wideValues(view, fields, [view.getUint32(at + 24, true), view.getUint32(at + 20, true), view.getUint32(at + 42, true)]);
    if (wide === null) return yield fail("zip64", "The entry has a field of ZIP64, and its ZIP64 values are not there or are not valid.", name);
    const [size, compressedSize, offset] = wide as [number, number, number];
    // Some programs write the Unix mode under the name of another system, and other programs read it there
    const mode = external >>> 16 === 0 ? null : (external >>> 16) & 0o7777;
    const modified = extendedTime(view, fields) ?? dosTime(date, time);
    at = afterRecord(view, at);
    yield { ok: true, record: { name, kind: entryKind(name, external, size), mode, flags, method, crc, compressedSize, size, offset, modified, nameSize: nameLength } };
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
function isFolder(record: Pick<CentralRecord, "kind" | "size">): boolean {
  return record.kind === "directory" && record.size === 0;
}

/**
 * These steps find the start of the compressed data of an entry after its local header, in an archive of `size` bytes. An entry of a list
 * has no `border`, and its data can then go to the end of the archive.
 */
function* locateData(entry: Pick<CentralRecord, "name" | "method" | "compressedSize" | "size" | "offset"> & { readonly border?: number }, size: number): Steps<{ readonly ok: true; readonly start: number } | Failure> {
  const { name, offset, compressedSize } = entry;
  if (entry.method === 0 && compressedSize !== entry.size) return fail("size", "The stored entry has two different sizes.", name);
  if (offset + LOCAL_SIZE > size) return fail("truncated", "The local header goes past the end of the bytes.", name);
  // No form of a name has more bytes than UTF-8, so one read gets the header and a name that is equal
  const header = yield* viewAt(offset, Math.min(LOCAL_SIZE + Buffer.byteLength(name), size - offset));
  if (header.getUint32(0, true) !== LOCAL_SIGNATURE) return fail("bad-record", "The local header has a wrong signature.", name);
  const nameSize = header.getUint16(26, true);
  const start = offset + LOCAL_SIZE + nameSize + header.getUint16(28, true);
  if (start + compressedSize > size) return fail("truncated", "The data of the entry goes past the end of the bytes.", name);
  // A program that reads an archive from a pipe has only the local name
  const same = LOCAL_SIZE + nameSize <= header.byteLength && nameOf(new Uint8Array(header.buffer, header.byteOffset + LOCAL_SIZE, nameSize), header.getUint16(6, true)) === name;
  if (!same) return fail("bad-record", "The local header has another name than the central directory.", name);
  if (start + compressedSize > (entry.border ?? size)) return fail("bad-record", OVERLAP, name);
  return { ok: true, start };
}

/** The record of one entry of an archive, from the central directory, without its bytes. */
export interface ZipEntryInfo {
  /** The path as the archive has it, as in `ArchiveEntry`. Join it to a folder only after a check of the entries with `findEscapes`. */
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

/** The place where the data of each listed entry must end. It is not a field of the public record, so a copy of a record has none. */
const BORDERS = new WeakMap<ZipEntryInfo, number>();

/** This function gives the public record of a central record that passed `refuseRecord`, and keeps its border. */
function entryInfo(record: CentralRecord & { readonly border: number }): ZipEntryInfo {
  const { name, kind, mode, crc, compressedSize, size, offset, modified } = record;
  const info: ZipEntryInfo = { name, kind, mode, method: record.method === 0 ? 0 : 8, crc, compressedSize, size, offset, modified };
  BORDERS.set(info, record.border);
  return info;
}

/** These steps give the record of each entry of an archive of `size` bytes. */
function* listSteps(size: number, limits: Pick<ArchiveOptions, "entries" | "folders">, byteLimit?: number): Steps<ZipListResult> {
  const directory = yield* readRecords(size, limitOf("entries", limits.entries, DEFAULT_ARCHIVE_LIMITS.entries), byteLimit);
  if (!directory.ok) return directory;
  const entries: ZipEntryInfo[] = [];
  for (const record of directory.records) {
    const refused = refuseRecord(record);
    if (refused !== null) return refused;
    if (!isFolder(record) || limits.folders === true) entries.push(entryInfo(record));
  }
  return { ok: true, entries };
}

/**
 * This function gives the record of each entry of the ZIP archive in `bytes`, in the order of the central directory. It
 * inflates no data and reads no local header. It gives the folder entries only with the option `folders`.
 *
 * The function sees the faults of the end records and of the central directory. Examples are a wrong count, an encrypted entry, an unknown
 * method, two files of one name and two entries in the same bytes. It does not see the faults that are only in a local header or in the
 * data of an entry. Examples are another name, a wrong CRC-32 and cut data. `readZipEntries` and the streams see these. The function
 * applies only the limit `entries`. The names and the times are the same as the names and the times of `readZipEntries`.
 */
export function listZipEntries(bytes: Uint8Array, limits: Pick<ArchiveOptions, "entries" | "folders"> = {}): ZipListResult {
  return fromBytes(bytes, listSteps(bytes.byteLength, limits));
}

/**
 * This function gives the result of `listZipEntries` for an archive that is not in memory. It reads only the records at the end of the
 * archive. `zipFileSource` gives the source of a file handle. The records can have 256 MiB, or 4 KiB for each entry of a higher limit.
 *
 * It gives a typed error for bad input, also for a source that ends before its size. Only an error of the source itself, for
 * example `EIO`, rejects the promise.
 */
export async function listZipEntriesFrom(source: ZipSource, limits: Pick<ArchiveOptions, "entries" | "folders"> = {}): Promise<ZipListResult> {
  return fromSource(source, listSteps(source.size, limits, directoryLimitOf(limits.entries ?? DEFAULT_ARCHIVE_LIMITS.entries)));
}

/** The limits of one stream. Each limit counts uncompressed bytes. A limit that is less than 0 or not a number is a `RangeError`. */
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

/**
 * The error that the iterator of `chunks` throws. Its field `error` has the kind `inflate`, `size` or `crc`. A source that ends
 * before the data of the entry gives the kind `truncated`. The field `cause` has the error of `node:zlib`, when there is one.
 */
export class ArchiveStreamError extends Error {
  /** The typed error of the stream. */
  readonly error: ArchiveError;

  constructor(error: ArchiveError) {
    super(error.message, error.cause === undefined ? undefined : { cause: error.cause });
    this.name = "ArchiveStreamError";
    this.error = error;
  }
}

/** The size of each chunk of a stored entry, and of each part of the deflated data that goes into the inflater. */
const STREAM_CHUNK = 64 * 1024;
const INFLATE_INPUT = 16 * 1024;

/**
 * This function starts a stream of the uncompressed bytes of one file of the ZIP archive in `bytes`. The stream
 * inflates one part at a time, thus memory does not hold the whole entry.
 *
 * The file is a name, or a record of `listZipEntries` of the same bytes. For a name, the function reads the full central directory. Use
 * the records for many files of one archive: then each call reads only the local header of its entry.
 *
 * The function checks the archive and the record of the entry before the stream starts. It does not throw on bad input.
 * It gives a typed error, or the kind `missing` when no file has the name.
 *
 * The iterator of `chunks` checks the size and the CRC-32 of the entry incrementally. When a check fails, it throws an
 * `ArchiveStreamError`. Thus the caller gets the bytes before the checks end. Use the data only after the loop ends
 * without an error. A `break` from the loop stops the inflater and releases it. Each loop over `chunks` starts a new stream.
 */
export function streamZipEntry(bytes: Uint8Array, file: string | ZipEntryInfo, limits: ZipStreamLimits = {}): ZipStreamResult {
  const entryLimit = limitOf("entryBytes", limits.entryBytes, DEFAULT_ZIP_STREAM_LIMITS.entryBytes);
  const entryCount = limitOf("entries", limits.entries, DEFAULT_ZIP_STREAM_LIMITS.entries);
  const found = typeof file === "string" ? findFile(bytes, file, entryCount) : { ok: true as const, entry: file };
  if (!found.ok) return found;
  const { entry } = found;
  const located = fromBytes(bytes, streamStart(entry, bytes.byteLength, entryLimit));
  if (!located.ok) return located;
  const data = bytes.subarray(located.start, located.start + entry.compressedSize);
  return { ok: true, entry, chunks: { [Symbol.asyncIterator]: () => entryChunks(parts(data, entry.method === 0 ? STREAM_CHUNK : INFLATE_INPUT), entry) } };
}

/** This function finds the record of the file `name` in the central directory. */
function findFile(bytes: Uint8Array, name: string, entryCount: number): { readonly ok: true; readonly entry: ZipEntryInfo } | { readonly ok: false; readonly error: ArchiveError | ZipMissingEntry } {
  const directory = fromBytes(bytes, readRecords(bytes.byteLength, entryCount));
  if (!directory.ok) return directory;
  const found = directory.records.find((record) => record.name === name && !isFolder(record));
  if (found === undefined) return { ok: false, error: { kind: "missing", message: "The archive has no file of the name.", entry: name } };
  return refuseRecord(found) ?? { ok: true, entry: entryInfo(found) };
}

/** These steps find the start of the data of an entry for a stream, after the check of its size. */
function* streamStart(entry: ZipEntryInfo, size: number, entryLimit: number): Steps<{ readonly ok: true; readonly start: number } | Failure> {
  if (entry.size > entryLimit) return fail("limit", `The entry has ${entry.size} bytes, more than the limit of ${entryLimit}.`, entry.name);
  const border = BORDERS.get(entry);
  return yield* locateData(border === undefined ? entry : { ...entry, border }, size);
}

/**
 * This function starts a stream of the uncompressed bytes of `entry` of an archive that is not in memory. The entry is a record of
 * `listZipEntriesFrom` with the same source. Memory holds one chunk, so the archive and the entry can be larger than the memory.
 *
 * The checks and the errors are the same as in `streamZipEntry`. Give the record itself, and not a copy.
 * For a copy, the function does not see that the data goes into the next entry. Only an error of the source itself rejects the promise, and the loop
 * over `chunks` throws it with no change. Do not close the handle of the source before the loop ends.
 */
export async function streamZipEntryFrom(source: ZipSource, entry: ZipEntryInfo, limits: Pick<ZipStreamLimits, "entryBytes"> = {}): Promise<ZipStreamResult> {
  const located = await fromSource(source, streamStart(entry, source.size, limitOf("entryBytes", limits.entryBytes, DEFAULT_ZIP_STREAM_LIMITS.entryBytes)));
  if (!located.ok) return located;
  const { start } = located;
  return { ok: true, entry, chunks: { [Symbol.asyncIterator]: () => entryChunks(sourceParts(source, start, entry.compressedSize), entry) } };
}

/** This generator gives the parts of a range of a source. */
async function* sourceParts(source: ZipSource, start: number, length: number): AsyncGenerator<Uint8Array, void, undefined> {
  const end = start + length;
  for (let at = start; at < end; at += STREAM_CHUNK) yield await readRange(source, at, Math.min(STREAM_CHUNK, end - at));
}

/** This generator gives the parts of `data` of at most `size` bytes. Each part is a view, not a copy. */
function* parts(data: Uint8Array, size: number): Generator<Uint8Array> {
  for (let at = 0; at < data.byteLength; at += size) yield data.subarray(at, at + size);
}

/** This function gives the error of a stream for `entry`. */
function streamError(kind: ArchiveErrorKind, message: string, entry: ZipEntryInfo, cause?: unknown): ArchiveStreamError {
  return new ArchiveStreamError(fail(kind, message, entry.name, cause).error);
}

/** The error of the input of a stream. With it, the reader knows that the error does not come from the inflater. */
class InputError extends Error {}

/** This generator gives the parts of the input with no change. It puts an error of the input in an `InputError`. */
async function* marked(input: Iterable<Uint8Array> | AsyncIterable<Uint8Array>): AsyncGenerator<Uint8Array, void, undefined> {
  try {
    yield* input;
  } catch (cause) {
    throw new InputError("The input of the stream gave an error.", { cause });
  }
}

/** This function tells if an error is from the inflater. The codes of zlib start with `Z_`. */
function isZlibError(error: unknown): boolean {
  return error instanceof Error && String((error as NodeJS.ErrnoException).code).startsWith("Z_");
}

/** This generator gives the uncompressed chunks of the compressed parts, with no check of the CRC-32 and the count. */
async function* plainChunks(input: AsyncIterable<Uint8Array>, entry: ZipEntryInfo): AsyncGenerator<Uint8Array, void, undefined> {
  if (entry.method === 0) {
    for await (const part of input) {
      yield new Uint8Array(part);
      // The event loop gets one turn after each chunk. Thus a large stored entry does not block the timers and the I/O.
      await turn();
    }
    return;
  }
  try {
    yield* throughTransform(input, createInflateRaw());
  } catch (error) {
    // Only an error of zlib tells about the data. The others are an error of the input, or an error that the caller gives to the iterator
    if (!isZlibError(error)) throw error;
    throw streamError("inflate", "The deflated data of the entry is not valid.", entry, error);
  }
}

/** This generator gives the uncompressed chunks of the entry, and it checks the size and the CRC-32 at the end. */
async function* entryChunks(input: Iterable<Uint8Array> | AsyncIterable<Uint8Array>, entry: ZipEntryInfo): AsyncGenerator<Uint8Array, void, undefined> {
  const { size } = entry;
  const crc = new Crc32();
  try {
    for await (const chunk of plainChunks(marked(input), entry)) {
      // The check before the yield stops a zip bomb at the size of its central record.
      if (crc.count + chunk.byteLength > size) throw streamError("size", `The entry inflates to more than its size of ${size} bytes.`, entry);
      crc.add(chunk);
      yield chunk;
    }
  } catch (error) {
    if (!(error instanceof InputError)) throw error;
    if (error.cause instanceof ShortRead) throw streamError("truncated", error.cause.message, entry);
    throw error.cause;
  }
  if (crc.count !== size) throw streamError("size", `The entry has ${crc.count} bytes, not its size of ${size} bytes.`, entry);
  if (crc.value !== entry.crc) throw streamError("crc", "The CRC-32 of the entry is not the CRC-32 of the central directory.", entry);
}
