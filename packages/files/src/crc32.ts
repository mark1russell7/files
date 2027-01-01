/** The CRC-32 of ZIP, gzip and PNG, for a whole array and for a stream of chunks. */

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

/** An incremental CRC-32 with the count of its bytes. */
export class Crc32 {
  #state = 0xffffffff;
  #count = 0;

  /** This method adds the bytes of one chunk. */
  add(bytes: Uint8Array): void {
    let c = this.#state;
    for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]!) & 0xff]! ^ (c >>> 8);
    this.#state = c;
    this.#count += bytes.length;
  }

  /** The CRC-32 of the bytes that `add` got. */
  get value(): number {
    return (this.#state ^ 0xffffffff) >>> 0;
  }

  /** The count of the bytes that `add` got. */
  get count(): number {
    return this.#count;
  }
}

/** This function gives the CRC-32 of `bytes`, as ZIP, gzip and PNG use it. */
export function crc32(bytes: Uint8Array): number {
  const crc = new Crc32();
  crc.add(bytes);
  return crc.value;
}
