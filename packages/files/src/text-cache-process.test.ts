import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FileTextCache } from "./text-cache.ts";

/** The time in which the writer must end its work. */
const LIMIT_MS = 30_000;

let root: string;
let file: string;
let writer: ChildProcess | undefined;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "files-two-process-"));
  file = join(root, "a.json");
});

afterEach(async () => {
  if (writer !== undefined && writer.exitCode === null && writer.signalCode === null) {
    const gone = once(writer, "exit");
    writer.kill();
    await gone;
  }
  writer = undefined;
  rmSync(root, { recursive: true, force: true });
});

/** This function starts a second Node.js process with the program `code`. The program gets the path of the file as its argument. */
function start(code: string): ChildProcess {
  writer = spawn(process.execPath, ["-e", code, file], { stdio: ["ignore", "inherit", "inherit", "ipc"], windowsHide: true });
  return writer;
}

/** The start of each program. On Windows, a rename to a file that a reader has open fails for a short time, so it tries again. */
const PROGRAM = `
  const { closeSync, openSync, renameSync, writeFileSync, writeSync } = require("node:fs");
  const file = process.argv[1];
  const documentOf = (n) => JSON.stringify({ n: String(n).padStart(4, "0"), body: String(n % 10).repeat(20_000 + n), end: String(n).padStart(4, "0") });
  const replace = (n) => {
    writeFileSync(file + ".tmp", documentOf(n));
    for (;;) try { return renameSync(file + ".tmp", file); } catch (error) { if (!["EPERM", "EACCES", "EBUSY"].includes(error.code)) throw error; }
  };
`;

/**
 * The document of a program: its number is at its start and at its end, so a half of a document is not a document.
 * Each document has a size of its own. A file system can give the file id of a removed file to a new file. So two documents of one size
 * in one tick of the clock can have the same stats, and the cache then gives the older one.
 */
interface Numbered {
  readonly n: string;
  readonly body: string;
  readonly end: string;
}

/** This function gives the document `n` with the text of a program. */
const documentOf = (n: number): string => JSON.stringify({ n: String(n).padStart(4, "0"), body: String(n % 10).repeat(20_000 + n), end: String(n).padStart(4, "0") });

/** This function gives the result of a read, and tries again on Windows while the rename of the other process has the file. */
function again<Value>(read: () => Value): Value {
  for (;;) {
    try {
      return read();
    } catch (error) {
      if (process.platform !== "win32" || !["EPERM", "EACCES", "EBUSY", "ENOENT"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
    }
  }
}

describe("FileTextCache with a writer in a second process", () => {
  it("gives a full document at each read while the other process replaces the file, and never one that is older than the file", async () => {
    const last = 400;
    writeFileSync(file, documentOf(0));
    const cache = new FileTextCache();
    const child = start(`${PROGRAM} for (let n = 1; n <= ${last}; n += 1) replace(n);`);
    const until = Date.now() + LIMIT_MS;
    const seen = new Set<number>();
    let before = 0;
    while (before < last) {
      // The file has the number `there` before the read of the cache. A text from memory that is older than the file has a smaller number.
      const there = Number((JSON.parse(again(() => readFileSync(file, "utf8"))) as Numbered).n);
      const text = again(() => cache.read(file)).text;
      const n = Number((JSON.parse(text) as Numbered).n);
      expect(text).toBe(documentOf(n));
      expect(n).toBeGreaterThanOrEqual(there);
      seen.add(n);
      before = n;
      if (Date.now() > until) throw new Error(`The writer is at the document ${n} of ${last} after ${LIMIT_MS} ms.`);
    }
    if (child.exitCode === null) await once(child, "exit");
    // The two processes worked at the same time: the reads saw documents between the first and the last one.
    expect(seen.size).toBeGreaterThan(2);
    expect(cache.read(file).text).toBe(readFileSync(file, "utf8"));
  }, LIMIT_MS + 10_000);

  it("gives the full document after the half of a document that the other process writes in place", async () => {
    const child = start(`${PROGRAM}
      const text = documentOf(3);
      const half = Math.floor(text.length / 2);
      const handle = openSync(file, "w");
      writeSync(handle, text.slice(0, half).padEnd(text.length, " "), 0);
      // A clock can have ticks of approximately 15 ms, so the second write waits for a later tick.
      process.on("message", () => setTimeout(() => { writeSync(handle, text.slice(half), half); closeSync(handle); process.send("all"); process.disconnect(); }, 100));
      process.send("half");
    `);
    await once(child, "message");
    const cache = new FileTextCache();
    // A write in place has no protection: the reader sees the half. The full document has the same size and the same file id.
    // Only the time of the change is different, and the next read must not take the half from memory.
    expect(() => JSON.parse(cache.read(file).text) as unknown).toThrow(SyntaxError);
    const all = once(child, "message");
    child.send("next");
    await all;
    expect(cache.read(file).text).toBe(documentOf(3));
    expect(cache.counts()).toMatchObject({ hits: 0, reads: 2 });
  }, LIMIT_MS);
});
