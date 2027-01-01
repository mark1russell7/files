/** Reads that start before the walk asks for them. */

/** The most reads at one time. Node.js does four operations of the file system at one time by default, and some more wait for a turn. */
const MAX_RUNNING = 16;
/** The most results that wait for the walk. Without this limit, a slow walk would hold the entries of each folder of a tree. */
const MAX_READY = 256;

/**
 * This class reads the paths of a plan in their order, some at one time. The walk goes depth first, so the paths of a new plan come before
 * the paths of the plans before it. The walk reads each path of a plan one time.
 */
export class ReadAhead<T> {
  readonly #start: (path: string) => Promise<T>;
  /** The paths with no read yet. The last one is the next one. */
  readonly #waiting: string[] = [];
  readonly #started = new Map<string, Promise<T>>();
  #running = 0;

  constructor(start: (path: string) => Promise<T>) {
    this.#start = start;
  }

  /** This method adds the paths that the walk reads next, in this order. */
  plan(paths: readonly string[]): void {
    for (let index = paths.length - 1; index >= 0; index--) this.#waiting.push(paths[index]!);
    this.#fill();
  }

  /** This method gives the result for one path. It rejects with the error of the read. */
  read(path: string): Promise<T> {
    const started = this.#started.get(path);
    if (started === undefined) {
      if (this.#waiting.at(-1) === path) this.#waiting.pop();
      return this.#start(path);
    }
    this.#started.delete(path);
    this.#fill();
    return started;
  }

  /** This method drops the paths with no read yet. The walk calls it at its end, also after an error or an abort. */
  stop(): void {
    this.#waiting.length = 0;
  }

  #fill(): void {
    while (this.#running < MAX_RUNNING && this.#started.size < MAX_READY && this.#waiting.length > 0) {
      const path = this.#waiting.pop()!;
      const done = (): void => {
        this.#running -= 1;
        this.#fill();
      };
      this.#running += 1;
      const result = this.#start(path);
      this.#started.set(path, result);
      // The walk gets an error from its own promise. A walk that ended does not ask for it
      result.then(done, done);
    }
  }
}
