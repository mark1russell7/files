import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type CachedText, FileTextCache } from "./text-cache.ts";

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
  const documentOf = (n) => JSON.stringify({ n, body: String(n % 10).repeat(20_000 + (n % 7) * 10_000), end: n });
  const replace = (n) => {
    writeFileSync(file + ".tmp", documentOf(n));
    for (;;) try { return renameSync(file + ".tmp", file); } catch (error) { if (!["EPERM", "EACCES", "EBUSY"].includes(error.code)) throw error; }
  };
`;

/** The document of a program: its number is at its start and at its end, so a half of a document is not a document. */
interface Numbered {
  readonly n: number;
  readonly body: string;
  readonly end: number;
}

/** This function reads the file, and tries again on Windows while the rename of the other process has the file. */
function readText(cache: FileTextCache): CachedText {
  for (;;) {
    try {
      return cache.read(file);
    } catch (error) {
      if (process.platform !== "win32" || !["EPERM", "EACCES", "EBUSY", "ENOENT"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
    }
  }
}

describe("FileTextCache with a writer in a second process", () => {
  it("gives a full document at each read while the other process replaces the file, and never an older one", async () => {
    const last = 400;
    writeFileSync(file, JSON.stringify({ n: 0, body: "", end: 0 }));
    const cache = new FileTextCache();
    const child = start(`${PROGRAM} for (let n = 1; n <= ${last}; n += 1) replace(n);`);
    const until = Date.now() + LIMIT_MS;
    const seen = new Set<number>();
    let before = 0;
    while (before < last) {
      const { n, body, end } = JSON.parse(readText(cache).text) as Numbered;
      expect(end).toBe(n);
      expect(body).toBe(n === 0 ? "" : String(n % 10).repeat(20_000 + (n % 7) * 10_000));
      expect(n).toBeGreaterThanOrEqual(before);
      seen.add(n);
      before = n;
      if (Date.now() > until) throw new Error(`The writer is at the document ${n} of ${last} after ${LIMIT_MS} ms.`);
    }
    if (child.exitCode === null) await once(child, "exit");
    // The two processes worked at the same time: the reads saw documents between the first and the last one.
    expect(seen.size).toBeGreaterThan(2);
    expect(cache.read(file).text).toBe(readFileSync(file, "utf8"));
  }, LIMIT_MS + 10_000);

  it("does not keep the half of a document that the other process writes in place", async () => {
    const child = start(`${PROGRAM}
      const text = documentOf(3);
      const half = text.length / 2;
      const handle = openSync(file, "w");
      writeSync(handle, text.slice(0, half));
      process.on("message", () => { writeSync(handle, text.slice(half)); closeSync(handle); process.send("all"); process.disconnect(); });
      process.send("half");
    `);
    await once(child, "message");
    const cache = new FileTextCache();
    // A write in place has no protection: the reader sees the half. The next read must not take it from memory.
    expect(() => JSON.parse(cache.read(file).text) as unknown).toThrow(SyntaxError);
    const all = once(child, "message");
    child.send("next");
    await all;
    expect(JSON.parse(cache.read(file).text)).toMatchObject({ n: 3, end: 3 });
    expect(cache.counts()).toMatchObject({ hits: 0, reads: 2 });
  }, LIMIT_MS);
});
