/** The sources of the bytes of a ZIP archive with random access: a file handle, or an object of the caller. */

import type { FileHandle } from "node:fs/promises";

/**
 * The bytes of an archive that are not in memory, for example a file or an HTTP server with ranges. The reader asks for the
 * records at the end of the archive, and then for the parts of each entry that the caller reads.
 */
export interface ZipSource {
  /** The count of the bytes of the archive. */
  readonly size: number;
  /** This method gives the `length` bytes at `offset`. It gives fewer bytes only when the source ends before them. */
  read(offset: number, length: number): Promise<Uint8Array>;
}

/**
 * This function gives a source that reads the file of `handle`. The size is the size of the file at the call. Each read names its
 * place, so two streams can use one handle, and the position of the handle does not change. The caller closes the handle.
 */
export async function zipFileSource(handle: FileHandle): Promise<ZipSource> {
  const { size } = await handle.stat();
  return {
    size,
    async read(offset, length) {
      const bytes = new Uint8Array(length);
      let done = 0;
      while (done < length) {
        const { bytesRead } = await handle.read(bytes, done, length - done, offset + done);
        if (bytesRead === 0) break;
        done += bytesRead;
      }
      return bytes.subarray(0, done);
    },
  };
}

/** The error of a source that gave fewer bytes than its size promises. */
export class ShortRead extends Error {}

/** This function reads a range of a source. It throws a `ShortRead` for a part of the range. It does not ask the source for 0 bytes. */
export async function readRange(source: ZipSource, offset: number, length: number): Promise<Uint8Array> {
  if (length === 0) return new Uint8Array(0);
  const bytes = await source.read(offset, length);
  if (bytes.byteLength !== length) throw new ShortRead(`The source gave ${bytes.byteLength} bytes, not ${length}.`);
  return bytes;
}
