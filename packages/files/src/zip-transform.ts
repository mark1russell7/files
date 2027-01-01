/** The way of a stream of chunks through a transform of `node:zlib`, with one error path and one release. */

import { Readable, type Transform } from "node:stream";

/**
 * This generator gives the output of `transform` for the input `chunks`. An error of the input is the error of the loop, with no
 * change. At the end, after an error and after a `break`, the function releases the transform and stops the input.
 */
export async function* throughTransform(chunks: Iterable<Uint8Array> | AsyncIterable<Uint8Array>, transform: Transform): AsyncGenerator<Uint8Array, void, undefined> {
  const source = Readable.from(chunks, { objectMode: false });
  // A pipe does not send an error on, and the loop below then has no end
  source.once("error", (error) => transform.destroy(error));
  source.pipe(transform);
  try {
    for await (const out of transform as AsyncIterable<Buffer>) yield new Uint8Array(out.buffer, out.byteOffset, out.byteLength);
  } finally {
    source.unpipe(transform);
    source.destroy();
    transform.destroy();
  }
}
