/** The CRC-32 of ZIP, gzip and PNG, for a whole array and for a stream of chunks. */
import zlib from "node:zlib";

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

/** This function gives the CRC-32 of `bytes` after the bytes with the CRC-32 `before`, with the table. */
export function tableCrc32(bytes: Uint8Array, before = 0): number {
  let c = ~before;
  for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]!) & 0xff]! ^ (c >>> 8);
  return ~c >>> 0;
}

/** The size of one call of `node:zlib`, which counts its bytes in 32 bits. */
const PART_SIZE = 2 ** 30;

/**
 * This function gives the CRC-32 of `bytes` after the bytes with the CRC-32 `before`, as ZIP, gzip and PNG use it.
 *
 * It uses `node:zlib`, which has the function since Node 22.2. An older version of Node 22 uses the table.
 */
export function crc32(bytes: Uint8Array, before = 0): number {
  // A named import of a function that the version does not have is an error at the start of the program
  const native = (zlib as { readonly crc32?: typeof zlib.crc32 }).crc32;
  if (native === undefined) return tableCrc32(bytes, before);
  let value = before;
  for (let at = 0; at < bytes.length; at += PART_SIZE) value = native(bytes.subarray(at, at + PART_SIZE), value);
  return value;
}

/** An incremental CRC-32 with the count of its bytes. */
export class Crc32 {
  #value = 0;
  #count = 0;

  /** This method adds the bytes of one chunk. */
  add(bytes: Uint8Array): void {
    this.#value = crc32(bytes, this.#value);
    this.#count += bytes.length;
  }

  /** The CRC-32 of the bytes that `add` got. */
  get value(): number {
    return this.#value;
  }

  /** The count of the bytes that `add` got. */
  get count(): number {
    return this.#count;
  }
}
