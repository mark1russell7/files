/** The streams that a caller gave and that a function did not read yet. */

/** The parts of a stream of Node that other async iterables do not have. */
interface NodeStreamParts {
  readonly on?: unknown;
  readonly destroy?: unknown;
}

/** This function tells if the bytes of an entry are a stream. An array of another realm, for example of `node:vm`, is not a stream. */
export const isStream = (bytes: Uint8Array | AsyncIterable<Uint8Array>): bytes is AsyncIterable<Uint8Array> => Symbol.asyncIterator in bytes;

/**
 * This function keeps an early error of a Node stream in the stream. A read stream opens its file at once, and an error with no listener
 * ends the process. With this listener, the loop over the stream gets the error when it starts.
 */
export function keepEarlyError(stream: unknown): void {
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

  /** This method tells that the loop over `stream` starts. From then, the loop releases the stream. */
  start(stream: AsyncIterable<Uint8Array>): void {
    this.#waiting.delete(stream);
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
