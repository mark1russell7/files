/**
 * A cache of the text of files. A server that reads the same files again and again takes the text of an unchanged file from memory.
 *
 * - A read examines the file first, with one `stat`. The cache compares the file id, the size, the time of the last write and the
 *   time of the last change. When these are the same as at the last read, the text comes from memory.
 * - The stats do not show each change. The clock of a file system has ticks, and a file system can give the id of a removed file to a
 *   new file. Thus two writes of the same size in one tick can have the same stats, also two atomic writes.
 * - Thus an entry counts only when its read started some time after the last change of the file. A later write then has another time.
 *   A read soon after a write reads the file again, until the write is old enough. Git has the same rule for its index.
 * - A read that sees a change during the read keeps no entry, so the next read reads the file again.
 * - The rule compares the clock of the computer with the clock of the file system. A network drive can have another clock. For a file
 *   on such a drive, call `forget` after the write, or from a watch of the folder.
 * - The cache holds at most `maxBytes` of text. The entry with the oldest read goes first.
 */

import { randomUUID } from "node:crypto";
import { readFileSync, statSync, type Stats } from "node:fs";
import { getHeapStatistics } from "node:v8";
import { pathKey } from "./paths.ts";

/** The text of a file, and its stats at the read. */
export interface CachedText {
  readonly text: string;
  readonly stats: Stats;
}

/** The counts of a cache, for a metric, a log or a test. */
export interface CacheCounts {
  /** The reads that came from memory. */
  readonly hits: number;
  /** The reads that did not come from memory. */
  readonly reads: number;
  /** The files in memory. */
  readonly entries: number;
  /** The size of the text in memory. One character counts as one byte. */
  readonly bytes: number;
  /** The size of the text of all reads that did not come from memory. One character counts as one byte. */
  readonly readBytes: number;
  /** The entries that the limit removed. A pass over more text than the limit removes each entry before its next read. */
  readonly evictions: number;
  /** The calls of `clear`. */
  readonly clears: number;
}

/** The default limit of a cache, 160 MiB, when the heap has room for it. */
export const DEFAULT_CACHE_BYTES: number = 160 * 1024 * 1024;

/** The limit is this number of times the size of the data, so the data can grow before the cache removes an entry. */
const DATA_TIMES = 3;

/** The upper bound of the limit is one eighth of the heap limit. A character uses 2 bytes at most, so the text uses a quarter of the heap at most. */
const HEAP_PART = 8;

/**
 * This function gives the limit of a cache for `dataBytes` of files: three times the data, and `DEFAULT_CACHE_BYTES` or more.
 * One eighth of `heapBytes` is the upper bound. The default of `heapBytes` is the heap limit of the process.
 */
export function cacheBytesFor(dataBytes: number, heapBytes: number = getHeapStatistics().heap_size_limit): number {
  return Math.min(Math.floor(heapBytes / HEAP_PART), Math.max(DEFAULT_CACHE_BYTES, dataBytes * DATA_TIMES));
}

/** This function tells if two stats are of the same file with no change between them. */
const same = (a: Stats, b: Stats): boolean => a.ino === b.ino && a.size === b.size && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs;

/** The age of a change from which each later change has another time. The longest tick of a clock is approximately 16 ms, on Windows. */
const SURE_MS = 50;

/** The same age on a file system that keeps whole seconds. FAT keeps each second one. */
const SURE_COARSE_MS = 2_100;

/**
 * This function tells if the last change of a file is old enough at the time `at`. Stats of that time then show each later change.
 * A file system with no time of the last change gives 0 for it, and then the time of the last write counts.
 */
function isSure({ ctimeMs, mtimeMs }: Stats, at: number): boolean {
  const changed = ctimeMs === 0 ? mtimeMs : ctimeMs;
  return at - changed >= (changed % 1000 === 0 ? SURE_COARSE_MS : SURE_MS);
}

/**
 * This function gives a mark of some files: the stats of each file that `FileTextCache` compares, or `absent` for a missing file.
 * Two equal marks tell that no file changed between them. Use it to keep a result that comes from many files.
 *
 * The stats of a file soon after a write do not show each later change. A mark with such a file is thus equal to no other mark.
 */
export function filesMark(files: readonly string[]): string {
  const at = Date.now();
  return files
    .map((file) => {
      const stats = statSync(file, { throwIfNoEntry: false });
      if (stats === undefined) return `${file} absent`;
      return `${file} ${stats.ino} ${stats.size} ${stats.mtimeMs} ${stats.ctimeMs}${isSure(stats, at) ? "" : ` ${randomUUID()}`}`;
    })
    .join("\n");
}

/** A file in memory. The value `sure` tells if its stats show each change after the read. */
interface Entry {
  readonly cached: CachedText;
  readonly sure: boolean;
}

/** A cache of the text of files, with a `stat` at each read. */
export class FileTextCache {
  readonly #entries = new Map<string, Entry>();
  #limit: number;
  #bytes = 0;
  #hits = 0;
  #reads = 0;
  #readBytes = 0;
  #evictions = 0;
  #clears = 0;

  /**
   * @param maxBytes the limit of the text in memory. One character counts as one byte. The default is `cacheBytesFor(0)`.
   * @throws RangeError when `maxBytes` is less than 0 or is not a number.
   */
  constructor(maxBytes: number = cacheBytesFor(0)) {
    if (!(maxBytes >= 0)) throw new RangeError(`The limit of the cache is ${maxBytes}. It must be 0 or more.`);
    this.#limit = maxBytes;
  }

  /** The limit of the text in memory. */
  get maxBytes(): number {
    return this.#limit;
  }

  /** This function sets the limit from the size of the files, with `cacheBytesFor`. It removes the oldest entries that pass a lower limit. */
  fit(dataBytes: number): void {
    this.#limit = cacheBytesFor(dataBytes);
    this.#trim();
  }

  /**
   * This function gives the text of a file as UTF-8, with its stats. An unchanged file gives the same object again.
   * It throws the error of `node:fs`, for example for a missing file.
   */
  read(file: string): CachedText {
    const key = pathKey(file);
    const entry = this.#entries.get(key);
    // The entry leaves the map first. Thus an error of the read leaves no old text, and a hit goes to the end of the order.
    if (entry !== undefined) this.#drop(key, entry);
    const at = Date.now();
    const before = statSync(file);
    const old = entry !== undefined && same(entry.cached.stats, before) ? entry : undefined;
    if (old?.sure === true) {
      this.#hits += 1;
      this.#keep(key, old);
      return old.cached;
    }
    this.#reads += 1;
    const text = readFileSync(file, "utf8");
    this.#readBytes += text.length;
    const stats = statSync(file);
    const still = same(before, stats);
    const cached: CachedText = still && old?.cached.text === text ? old.cached : { text, stats };
    if (still && text.length <= this.#limit) {
      this.#keep(key, { cached, sure: isSure(stats, at) });
      this.#trim();
    }
    return cached;
  }

  /** This function removes the entry of a file. Call it after a write to a network drive, or from a watch. */
  forget(file: string): void {
    const key = pathKey(file);
    const entry = this.#entries.get(key);
    if (entry !== undefined) this.#drop(key, entry);
  }

  /** This function removes all entries, for example when a watch lost events. */
  clear(): void {
    this.#entries.clear();
    this.#bytes = 0;
    this.#clears += 1;
  }

  /** This function gives the counts of the cache since its start. */
  counts(): CacheCounts {
    return { hits: this.#hits, reads: this.#reads, entries: this.#entries.size, bytes: this.#bytes, readBytes: this.#readBytes, evictions: this.#evictions, clears: this.#clears };
  }

  #keep(key: string, entry: Entry): void {
    this.#entries.set(key, entry);
    this.#bytes += entry.cached.text.length;
  }

  #drop(key: string, entry: Entry): void {
    this.#entries.delete(key);
    this.#bytes -= entry.cached.text.length;
  }

  #trim(): void {
    for (const [key, entry] of this.#entries) {
      if (this.#bytes <= this.#limit) return;
      this.#drop(key, entry);
      this.#evictions += 1;
    }
  }
}
