/**
 * The records of a ZIP archive: their signatures, their sizes and the bytes of each one. The reader and the writer use them.
 *
 * A size, an offset or a count that is too large for its field goes to a ZIP64 record. Then the field itself has its largest value.
 */

/**
 * The kind of an entry of an archive. The kind comes from the Unix type of the entry, or from the folder flag of DOS.
 * An entry with no bytes and a `/` at the end of its name is a folder too. `other` is a device, a FIFO or a socket.
 */
export type ArchiveEntryKind = "file" | "directory" | "symlink" | "other";

export const END_SIGNATURE = 0x06054b50;
export const ZIP64_END_SIGNATURE = 0x06064b50;
export const ZIP64_LOCATOR_SIGNATURE = 0x07064b50;
export const CENTRAL_SIGNATURE = 0x02014b50;
export const LOCAL_SIGNATURE = 0x04034b50;
export const DESCRIPTOR_SIGNATURE = 0x08074b50;
export const END_SIZE = 22;
export const CENTRAL_SIZE = 46;
export const LOCAL_SIZE = 30;
export const ZIP64_END_SIZE = 56;
export const ZIP64_LOCATOR_SIZE = 20;
/** The extra field of ZIP64: the values that are too large for the fields of the record. */
export const ZIP64_ID = 0x0001;
/** The extra field of the extended timestamp: the time of change in seconds since the epoch, UTC. */
export const EXTENDED_TIME_ID = 0x5455;
export const FLAG_ENCRYPTED = 0x0001;
/** The flag of an entry whose CRC-32 and sizes come after its data, in a descriptor. */
export const FLAG_DESCRIPTOR = 0x0008;
export const FLAG_UTF8 = 0x0800;
/** The folder flag of DOS in the external attributes. */
export const DOS_FOLDER = 0x10;
/** The type bits of a Unix mode, and the type of each kind that the writer writes. */
export const TYPE_BITS = 0o170000;
export const UNIX_TYPES = { file: 0o100000, directory: 0o040000, symlink: 0o120000 } as const;
/** The largest values of a field of 16 bits and of a field of 32 bits. Each one also tells that the value is in a ZIP64 record. */
export const MAX16 = 0xffff;
export const MAX32 = 0xffffffff;
/** The last second of the extended timestamp, 2038-01-19. The field is a signed number of 32 bits. */
export const MAX_SECONDS = 0x7fffffff;

/** The versions of the format: 2.0 for deflate and folders, and 4.5 for ZIP64. */
const VERSION = 20;
const VERSION_ZIP64 = 45;
/** The high byte of the field "made by" for Unix, for an entry with a Unix mode. */
const UNIX = 3 << 8;

/** The fields of an entry that its local header and its central record share. */
export interface EntryFields {
  /** The name in UTF-8. */
  readonly name: Uint8Array;
  readonly method: 0 | 8;
  readonly dosTime: number;
  readonly dosDate: number;
  /** The seconds since the epoch of the extended timestamp, or `undefined` for no field. */
  readonly seconds: number | undefined;
  /** The external attributes: the Unix type and mode, and the folder flag. */
  readonly external: number;
  /** The value `true` writes the sizes after the data, in a descriptor. */
  readonly descriptor: boolean;
  /** The offset of the local header. */
  readonly offset: number;
}

/** The CRC-32 and the sizes of the data of an entry. */
export interface DataFields {
  readonly crc: number;
  readonly compressedSize: number;
  readonly size: number;
}

/** This function gives a new array and its view. */
function record(length: number): { readonly bytes: Uint8Array; readonly view: DataView } {
  const bytes = new Uint8Array(length);
  return { bytes, view: new DataView(bytes.buffer) };
}

/** This function writes an integer of at most 2 ** 53 in a field of 64 bits. */
function setWide(view: DataView, at: number, value: number): void {
  view.setBigUint64(at, BigInt(value), true);
}

/** This function gives the extra fields of a record: the extended timestamp, and the values of ZIP64 when there are some. */
function extraFields(seconds: number | undefined, wide: readonly number[]): Uint8Array {
  const timeSize = seconds === undefined ? 0 : 9;
  const { bytes, view } = record(timeSize + (wide.length === 0 ? 0 : 4 + 8 * wide.length));
  if (seconds !== undefined) {
    view.setUint16(0, EXTENDED_TIME_ID, true);
    view.setUint16(2, 5, true);
    view.setUint8(4, 1);
    view.setUint32(5, seconds, true);
  }
  if (wide.length > 0) {
    view.setUint16(timeSize, ZIP64_ID, true);
    view.setUint16(timeSize + 2, 8 * wide.length, true);
    wide.forEach((value, index) => setWide(view, timeSize + 4 + 8 * index, value));
  }
  return bytes;
}

/** This function writes the fields that a local header and a central record have in the same order, from the needed version to the sizes. */
function setShared(view: DataView, at: number, entry: EntryFields, data: DataFields, zip64: boolean): void {
  view.setUint16(at, zip64 ? VERSION_ZIP64 : VERSION, true);
  view.setUint16(at + 2, FLAG_UTF8 | (entry.descriptor ? FLAG_DESCRIPTOR : 0), true);
  view.setUint16(at + 4, entry.method, true);
  view.setUint16(at + 6, entry.dosTime, true);
  view.setUint16(at + 8, entry.dosDate, true);
  view.setUint32(at + 10, data.crc, true);
  view.setUint32(at + 14, Math.min(data.compressedSize, MAX32), true);
  view.setUint32(at + 18, Math.min(data.size, MAX32), true);
  view.setUint16(at + 22, entry.name.length, true);
}

/**
 * This function gives the local header of an entry, with its name and its extra fields. With `always`, the header has the ZIP64 field
 * also for small sizes. With a descriptor, `data` is `undefined`, and the sizes are zero. The header then has the ZIP64 field too.
 * A program that reads from a pipe learns from it that the sizes of the descriptor have 64 bits.
 */
export function localHeader(entry: EntryFields, data: DataFields | undefined, always: boolean): Uint8Array {
  const known = data ?? { crc: 0, compressedSize: 0, size: 0 };
  // A local header has the two sizes in its ZIP64 field, or none
  const zip64 = always || data === undefined || known.size >= MAX32 || known.compressedSize >= MAX32;
  const extra = extraFields(entry.seconds, zip64 ? [known.size, known.compressedSize] : []);
  const { bytes, view } = record(LOCAL_SIZE + entry.name.length + extra.length);
  view.setUint32(0, LOCAL_SIGNATURE, true);
  setShared(view, 4, entry, zip64 ? { crc: known.crc, compressedSize: MAX32, size: MAX32 } : known, zip64);
  view.setUint16(28, extra.length, true);
  bytes.set(entry.name, LOCAL_SIZE);
  bytes.set(extra, LOCAL_SIZE + entry.name.length);
  return bytes;
}

/** This function gives the descriptor of an entry, which comes after its data. Its sizes have 64 bits, as the local header tells. */
export function dataDescriptor({ crc, compressedSize, size }: DataFields): Uint8Array {
  const { bytes, view } = record(24);
  view.setUint32(0, DESCRIPTOR_SIGNATURE, true);
  view.setUint32(4, crc, true);
  setWide(view, 8, compressedSize);
  setWide(view, 16, size);
  return bytes;
}

/** This function gives the record of an entry in the central directory. Its ZIP64 field has only the values that are too large. */
export function centralHeader(entry: EntryFields, data: DataFields, always: boolean): Uint8Array {
  // The order of the values in the field is fixed: the size, the compressed size, the offset
  const wide = [data.size, data.compressedSize, entry.offset].filter((value) => always || value >= MAX32);
  const extra = extraFields(entry.seconds, wide);
  const { bytes, view } = record(CENTRAL_SIZE + entry.name.length + extra.length);
  const zip64 = wide.length > 0;
  view.setUint32(0, CENTRAL_SIGNATURE, true);
  view.setUint16(4, (entry.external === 0 ? 0 : UNIX) | (zip64 ? VERSION_ZIP64 : VERSION), true);
  setShared(view, 6, entry, always ? { crc: data.crc, compressedSize: MAX32, size: MAX32 } : data, zip64);
  view.setUint16(30, extra.length, true);
  view.setUint32(38, entry.external, true);
  view.setUint32(42, always ? MAX32 : Math.min(entry.offset, MAX32), true);
  bytes.set(entry.name, CENTRAL_SIZE);
  bytes.set(extra, CENTRAL_SIZE + entry.name.length);
  return bytes;
}

/**
 * This function gives the end records for a central directory of `count` records and `size` bytes at `offset`.
 * The ZIP64 records are there when a value needs them, or with `always`.
 */
export function endRecords(count: number, size: number, offset: number, always: boolean): Uint8Array {
  const zip64 = always || count >= MAX16 || size >= MAX32 || offset >= MAX32;
  const before = zip64 ? ZIP64_END_SIZE + ZIP64_LOCATOR_SIZE : 0;
  const { bytes, view } = record(before + END_SIZE);
  if (zip64) {
    view.setUint32(0, ZIP64_END_SIGNATURE, true);
    // The size of the record after this field
    setWide(view, 4, ZIP64_END_SIZE - 12);
    view.setUint16(12, UNIX | VERSION_ZIP64, true);
    view.setUint16(14, VERSION_ZIP64, true);
    setWide(view, 24, count);
    setWide(view, 32, count);
    setWide(view, 40, size);
    setWide(view, 48, offset);
    view.setUint32(ZIP64_END_SIZE, ZIP64_LOCATOR_SIGNATURE, true);
    setWide(view, ZIP64_END_SIZE + 8, offset + size);
    view.setUint32(ZIP64_END_SIZE + 16, 1, true);
  }
  view.setUint32(before, END_SIGNATURE, true);
  view.setUint16(before + 8, zip64 ? MAX16 : count, true);
  view.setUint16(before + 10, zip64 ? MAX16 : count, true);
  view.setUint32(before + 12, zip64 ? MAX32 : size, true);
  view.setUint32(before + 16, zip64 ? MAX32 : offset, true);
  return bytes;
}
