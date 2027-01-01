/** The streams that a caller gave and that a function did not read yet. */

/** The parts of a stream of Node that other async iterables do not have. */
interface NodeStreamParts {
  readonly on?: unknown;
  readonly destroy?: unknown;
}

/** This function tells if a value is a stream: an async iterable. An array of bytes is not a stream, also when it is of another realm, for example of `node:vm`. */
export const isStream = <T>(value: T): value is T & AsyncIterable<Uint8Array> => typeof value === "object" && value !== null && Symbol.asyncIterator in value;

/**
 * This function keeps an early error of a Node stream in the stream. A read stream opens its file at once, and an error with no listener
 * ends the process. With this listener, the loop over the stream gets the error when it starts.
 */
function keepEarlyError(stream: AsyncIterable<Uint8Array>): void {
  const { on } = stream as NodeStreamParts;
  if (typeof on === "function") on.call(stream, "error", () => undefined);
}

/** The streams that wait for their turn. At the end, `release` stops each stream that had no turn, so no file stays open. */
export class WaitingStreams {
  readonly #waiting = new Set<AsyncIterable<Uint8Array>>();

  /** This method adds the stream of an entry. It does nothing for bytes. */
  add(bytes: Uint8Array | AsyncIterable<Uint8Array>): void {
    if (!isStream(bytes) || this.#waiting.has(bytes)) return;
    keepEarlyError(bytes);
    this.#waiting.add(bytes);
  }

  /** This generator gives the chunks of `stream`. At its start, the stream does not wait more, and the loop stops it. */
  async *read(stream: AsyncIterable<Uint8Array>): AsyncGenerator<Uint8Array, void, undefined> {
    this.#waiting.delete(stream);
    for await (const chunk of stream) yield chunk;
  }

  /** This method stops each stream that waits. An error of a stop is not the error that the caller needs, so the method drops it. */
  async release(): Promise<void> {
    for (const stream of this.#waiting) {
      const { destroy } = stream as NodeStreamParts;
      try {
        if (typeof destroy === "function") destroy.call(stream);
        else await stream[Symbol.asyncIterator]().return?.();
      } catch {
        // The next stream must also stop
      }
    }
    this.#waiting.clear();
  }
}
