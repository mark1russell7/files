/**
 * The writers of a ZIP archive. `writeZipEntries` gives the bytes of a whole archive. `writeZipChunks` gives an archive as chunks, so
 * memory holds one chunk of one entry and the records of the central directory.
 */

import { constants, createDeflateRaw, deflateRawSync } from "node:zlib";
import { Crc32, crc32 } from "./crc32.ts";
import { centralHeader, dataDescriptor, DOS_FOLDER, endRecords, localHeader, MAX16, MAX_SECONDS, UNIX_TYPES, type ArchiveEntryKind, type DataFields, type EntryFields } from "./zip-records.ts";
import { isStream, WaitingStreams } from "./waiting-streams.ts";
import { throughTransform } from "./zip-transform.ts";

/** The fields of an entry for the two writers, without its bytes. */
export interface ZipWriteFields {
  /**
   * The path in the archive, with `/` separators. The writer writes it in UTF-8 with the UTF-8 flag. Each entry has its own name. A `\`, half
   * of a surrogate pair and a name of more than 65,535 bytes are errors, because the readers do not agree on such names.
   */
  readonly name: string;
  /** The kind. The bytes of a symbolic link are its target. The name of a folder ends with `/`. Default: `directory` for such a name with no bytes, else `file`. */
  readonly kind?: ArchiveEntryKind;
  /** The permission bits. Default: `null`, and the archive has no Unix mode for a file or a folder. */
  readonly mode?: number | null;
  /**
   * The time of the last change of the file. Default: `null`, and the reader gives `null` for the entry. The DOS date of such an entry is 0
   * on purpose, because each valid date is a time that the caller did not give. Some programs show the day 1980-00-00 for it.
   */
  readonly modified?: Date | null;
  /** The method: 8 (deflate) or 0 (stored). Default: 8. */
  readonly method?: 0 | 8;
}

/** One entry for the writer. */
export interface ZipWriteEntry extends ZipWriteFields {
  /** The uncompressed bytes of the file. */
  readonly bytes: Uint8Array;
}

/** One entry for `writeZipChunks`. Its bytes are an array, or a stream of chunks, for example a read stream of a file. */
export interface ZipChunksEntry extends ZipWriteFields {
  /** The uncompressed bytes of the file. The writer reads a stream one time, when the turn of its entry comes. */
  readonly bytes: Uint8Array | AsyncIterable<Uint8Array>;
}

/** The options of the writers. */
export interface ZipWriteOptions {
  /**
   * The value `auto` writes the ZIP64 records only when a size, an offset or the count of the entries needs them. A stream has no size
   * before its end, so its local header and its descriptor always have the ZIP64 form. The value `always` writes the records in each
   * case, for a test of a program that reads them. The default is `auto`.
   */
  readonly zip64?: "auto" | "always" | undefined;
}

/** This function gives the DOS date and time of a time in UTC. A time before 1980 gives 0 and 0, and it has the extended field. */
function dosFields(time: Date): { readonly date: number; readonly time: number } {
  const year = time.getUTCFullYear();
  if (year < 1980) return { date: 0, time: 0 };
  const date = ((year - 1980) << 9) | ((time.getUTCMonth() + 1) << 5) | time.getUTCDate();
  return { date, time: (time.getUTCHours() << 11) | (time.getUTCMinutes() << 5) | (time.getUTCSeconds() >>> 1) };
}

/** This function gives the external attributes of an entry: its Unix type and mode. A file or a folder with no mode has 0. */
function externalOf(entry: ZipChunksEntry): number {
  const empty = !isStream(entry.bytes) && entry.bytes.length === 0;
  const kind = entry.kind ?? (entry.name.endsWith("/") && empty ? "directory" : "file");
  if (kind === "other") throw new RangeError(`The entry "${entry.name}" is a special file, which the writer does not write.`);
  if (kind === "directory" && (!entry.name.endsWith("/") || !empty)) throw new RangeError(`The folder "${entry.name}" has bytes, or its name does not end with "/".`);
  const mode = entry.mode ?? (kind === "symlink" ? 0o777 : null);
  if (mode === null) return 0;
  if (!Number.isInteger(mode) || mode < 0 || mode > 0o7777) throw new RangeError(`The mode of the entry "${entry.name}" is ${mode}, not permission bits.`);
  return (((UNIX_TYPES[kind] | mode) << 16) | (kind === "directory" ? DOS_FOLDER : 0)) >>> 0;
}

/** This function gives the bytes of a name. It throws for a name that a reader does not give back. */
function nameBytes(name: string): Uint8Array {
  const shown = JSON.stringify(name.length > 80 ? `${name.slice(0, 80)}…` : name);
  if (name.includes("\\")) throw new RangeError(`The name ${shown} of an entry has a "\\". Use "/" between the names of the folders.`);
  if (!name.isWellFormed()) throw new RangeError(`The name ${shown} of an entry has half of a surrogate pair, which UTF-8 does not have.`);
  const bytes = new TextEncoder().encode(name);
  if (bytes.length > MAX16) throw new RangeError(`The name ${shown} of an entry has ${bytes.length} bytes, more than the ${MAX16} bytes of the format.`);
  return bytes;
}

/** This function gives the fields of the records of an entry whose local header is at `offset`. It throws for a field that is not valid. */
function fieldsOf(entry: ZipChunksEntry, offset: number): EntryFields {
  const method = entry.method ?? 8;
  if (method !== 0 && method !== 8) throw new RangeError(`The method of the entry "${entry.name}" is ${String(method)}, not 0 or 8.`);
  const external = externalOf(entry);
  const modified = entry.modified ?? null;
  if (modified !== null && !(modified.getTime() >= 0 && modified.getUTCFullYear() <= 2107)) throw new RangeError(`The time of the entry "${entry.name}" is not in the years 1970 to 2107.`);
  // The field is a signed number, so a later time has only its DOS time
  const unix = modified === null ? undefined : Math.floor(modified.getTime() / 1000);
  const seconds = unix !== undefined && unix <= MAX_SECONDS ? unix : undefined;
  const dos = modified === null ? { date: 0, time: 0 } : dosFields(modified);
  const descriptor = isStream(entry.bytes);
  return { name: nameBytes(entry.name), method, dosTime: dos.time, dosDate: dos.date, seconds, external, descriptor, offset };
}

/**
 * This function gives the deflate data of `bytes` in parts of at most `partSize` bytes of input. The parts together are one deflate
 * stream. One call of zlib takes a length of 32 bits, so an array of 4 GiB or more does not fit in one call.
 */
export function deflateParts(bytes: Uint8Array, partSize: number = 2 ** 30): Uint8Array[] {
  const parts: Uint8Array[] = [];
  let at = 0;
  // A sync flush ends a part at a full byte, and only the last part ends the stream
  for (; bytes.length - at > partSize; at += partSize) parts.push(new Uint8Array(deflateRawSync(bytes.subarray(at, at + partSize), { finishFlush: constants.Z_SYNC_FLUSH })));
  parts.push(new Uint8Array(deflateRawSync(bytes.subarray(at))));
  return parts;
}

/** This function gives the data of an entry from its whole bytes, with its CRC-32 and its sizes. */
function wholeData(bytes: Uint8Array, method: 0 | 8): { readonly data: readonly Uint8Array[]; readonly fields: DataFields } {
  const data = method === 8 ? deflateParts(bytes) : [bytes];
  return { data, fields: { crc: crc32(bytes), compressedSize: data.reduce((sum, part) => sum + part.length, 0), size: bytes.length } };
}

/** The central directory of an archive during its write. */
class Directory {
  readonly #records: Uint8Array[] = [];
  readonly #names = new Set<string>();
  readonly #always: boolean;
  /** The offset of the next byte of the archive. */
  offset = 0;

  constructor(options: ZipWriteOptions) {
    this.#always = options.zip64 === "always";
  }

  /** This method gives the fields of the next entry. It throws for an entry that is not valid, and for a second entry of one name. */
  next(entry: ZipChunksEntry): EntryFields {
    if (this.#names.has(entry.name)) throw new RangeError(`The archive has two entries of the name ${JSON.stringify(entry.name)}. Programs do not agree on the one that they extract.`);
    this.#names.add(entry.name);
    return fieldsOf(entry, this.offset);
  }

  /** This method counts the bytes of a part of the archive, and gives the part. */
  put(part: Uint8Array): Uint8Array {
    this.offset += part.length;
    return part;
  }

  local(entry: EntryFields, data?: DataFields): Uint8Array {
    return this.put(localHeader(entry, data, this.#always));
  }

  descriptor(data: DataFields): Uint8Array {
    return this.put(dataDescriptor(data));
  }

  add(entry: EntryFields, data: DataFields): void {
    this.#records.push(centralHeader(entry, data, this.#always));
  }

  /** This method gives the central directory and the end records. */
  finish(): Uint8Array[] {
    const start = this.offset;
    const size = this.#records.reduce((sum, part) => sum + part.length, 0);
    return [...this.#records, endRecords(this.#records.length, size, start, this.#always)];
  }
}

/**
 * This function writes a ZIP archive of the entries, in their order. `readZipEntries` reads each entry back with its
 * name, its kind, its mode and its bytes. A time of change has an extended timestamp field, thus the reader gives it to
 * the second. The field ends on 2038-01-19. A later time has only its DOS time, which has steps of 2 seconds. The same entries give the same bytes with the same version of zlib.
 *
 * An archive with 65,535 entries or more, or with 4 GiB or more, has ZIP64 records. For a large archive, use `writeZipChunks`.
 *
 * @throws RangeError for a time before 1970 or after 2107, and for a method other than 0 or 8. It is also the error of a second entry of
 * one name. A name with a `\`, with half of a surrogate pair or with more than 65,535 bytes gives this error too. The function also throws for
 * a mode that is not permission bits and for the kind `other`. A folder with bytes, or with no `/` at the end of its name,
 * is an error too.
 */
export function writeZipEntries(entries: readonly ZipWriteEntry[], options: ZipWriteOptions = {}): Uint8Array<ArrayBuffer> {
  const directory = new Directory(options);
  const parts: Uint8Array[] = [];
  for (const entry of entries) {
    const fields = directory.next(entry);
    const { data, fields: sizes } = wholeData(entry.bytes, fields.method);
    parts.push(directory.local(fields, sizes), ...data.map((part) => directory.put(part)));
    directory.add(fields, sizes);
  }
  // A call with one argument for each record is too large for the stack of a large archive
  const all = [...parts, ...directory.finish()];
  const out = new Uint8Array(all.reduce((sum, part) => sum + part.length, 0));
  let at = 0;
  for (const part of all) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

/** This generator gives the chunks of a stream with bytes, and counts them in `crc`. */
async function* counted(chunks: AsyncIterable<Uint8Array>, name: string, crc: Crc32): AsyncGenerator<Uint8Array, void, undefined> {
  for await (const chunk of chunks) {
    // A read stream with an encoding gives texts, and a text has no CRC-32
    if (Object.prototype.toString.call(chunk) !== "[object Uint8Array]") throw new TypeError(`The stream of the entry "${name}" gave a value that is not a Uint8Array.`);
    if (chunk.length === 0) continue;
    crc.add(chunk);
    yield chunk;
  }
}

/** This generator gives the chunks of `writeZipChunks`. At its end, it stops the streams in `waiting`. */
async function* archiveChunks(entries: Iterable<ZipChunksEntry> | AsyncIterable<ZipChunksEntry>, options: ZipWriteOptions, waiting: WaitingStreams): AsyncGenerator<Uint8Array, void, undefined> {
  const directory = new Directory(options);
  try {
    for await (const entry of entries) {
      waiting.add(entry.bytes);
      const fields = directory.next(entry);
      if (!isStream(entry.bytes)) {
        const { data, fields: sizes } = wholeData(entry.bytes, fields.method);
        yield directory.local(fields, sizes);
        for (const part of data) if (part.length > 0) yield directory.put(part);
        directory.add(fields, sizes);
        continue;
      }
      yield directory.local(fields);
      const crc = new Crc32();
      const start = directory.offset;
      const source = counted(waiting.read(entry.bytes), entry.name, crc);
      for await (const chunk of fields.method === 8 ? throughTransform(source, createDeflateRaw()) : source) yield directory.put(chunk);
      const sizes = { crc: crc.value, compressedSize: directory.offset - start, size: crc.count };
      yield directory.descriptor(sizes);
      directory.add(fields, sizes);
    }
    yield* directory.finish();
  } finally {
    await waiting.release();
  }
}

/**
 * This function writes a ZIP archive of the entries, in their order, as chunks. The bytes of an entry can be a stream, so the writer
 * holds one chunk in memory, not a whole entry. Give the result to `writeFileAtomic` for a file with the whole archive or no file.
 *
 * The entries can come from an async generator, which opens each file at the turn of its entry. An entry with a stream has its sizes
 * after its data, in a descriptor. Each program that reads the central directory reads such an entry. The fields, their checks and
 * the ZIP64 records are the same as in `writeZipEntries`.
 *
 * An error of a stream or of a check goes to the loop of the caller, also when a read stream cannot open its file. At an error or a
 * `break`, the function stops the stream of the entry and the other streams of an array of entries. The methods `return` and `throw` of
 * the result do this also before the loop starts, and while a Node stream gives no data. `writeFileAtomic` and `Readable.from` use them
 * after a failure.
 *
 * Give streams that are open before the call in an array. The function does not see the streams of another iterable, for example the
 * values of a `Map`, before their turn. An early error of such a stream ends the process.
 */
export function writeZipChunks(entries: Iterable<ZipChunksEntry> | AsyncIterable<ZipChunksEntry>, options: ZipWriteOptions = {}): AsyncGenerator<Uint8Array, void, undefined> {
  const waiting = new WaitingStreams();
  // The streams of an array are open before their turn, so each one can fail while the writer reads another one
  if (Array.isArray(entries)) for (const entry of entries as readonly ZipChunksEntry[]) waiting.add(entry.bytes);
  const chunks = archiveChunks(entries, options, waiting);
  // A generator that did not start does not do its `finally`
  const end = chunks.return.bind(chunks);
  const fail = chunks.throw.bind(chunks);
  chunks.return = async (value) => {
    await waiting.release();
    return end(value);
  };
  chunks.throw = async (error) => {
    await waiting.release();
    return fail(error);
  };
  return chunks;
}
