/**
 * The atomic write in processes of its own: a process that stops before each operation of a write, two processes that write one file
 * while this process reads it, and a target that a reader has open.
 */

import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import { closeSync, mkdtempSync, openSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { writeFileAtomic, writeFileAtomicSync } from "./atomic.ts";

/** The time in which the processes of one test must end their work. */
const LIMIT_MS = 30_000;

const IS_WINDOWS = process.platform === "win32";
const MODULE = new URL("./atomic.ts", import.meta.url).href;
/** The option of a child that loads a TypeScript file. Node.js 22 has the types off before 22.18. */
const TYPES: readonly string[] = process.features.typescript ? [] : ["--experimental-strip-types"];

let folder: string;
let file: string;
let children: ChildProcess[] = [];

beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), "files-atomic-process-"));
  file = join(folder, "data.txt");
});

afterEach(async () => {
  for (const child of children) {
    if (child.exitCode !== null || child.signalCode !== null) continue;
    const gone = once(child, "exit");
    child.kill("SIGKILL");
    await gone;
  }
  children = [];
  rmSync(folder, { recursive: true, force: true });
});

/** This function starts a Node.js process with the module `code`. It gives the end of the process: its exit code and its signal. */
function start(code: string, ...args: string[]): Promise<{ readonly code: number | null; readonly signal: NodeJS.Signals | null }> {
  const child = spawn(process.execPath, [...TYPES, "--input-type=module", "-e", code, MODULE, file, ...args], { stdio: ["ignore", "ignore", "inherit"], windowsHide: true });
  children.push(child);
  return once(child, "exit").then(([exit, signal]) => ({ code: exit as number | null, signal: signal as NodeJS.Signals | null }));
}

/**
 * This program writes the file one time, and it kills itself before the operation with the number `at`. Before it stops at the write
 * of the data, it writes one half of the data. When the write has fewer operations, the program ends with the code 0.
 */
const CRASH = `
  import fs from "node:fs";
  import { syncBuiltinESMExports } from "node:module";
  const [url, file, form, at] = process.argv.slice(1);
  const { writeFileAtomic, writeFileAtomicSync } = await import(url);
  let left = Number(at);
  const stop = () => process.kill(process.pid, "SIGKILL");
  const wrap = (owner, name, half) => {
    const act = owner[name];
    owner[name] = Object.assign(function (...args) {
      if (left-- === 0) {
        half?.(...args);
        stop();
      }
      return act.apply(this, args);
    }, act);
  };
  const halfOf = (data) => data.slice(0, data.length / 2);
  if (form === "sync") {
    for (const name of ["statSync", "openSync", "fchmodSync", "fsyncSync", "closeSync", "renameSync"]) wrap(fs, name);
    wrap(fs.realpathSync, "native");
    const { writeSync } = fs;
    wrap(fs, "writeFileSync", (fd, data) => writeSync(fd, halfOf(data)));
  } else {
    for (const name of ["realpath", "stat", "rename"]) wrap(fs.promises, name);
    const { open } = fs.promises;
    const { writeSync } = fs;
    fs.promises.open = async (...args) => {
      const handle = await open(...args);
      for (const name of ["chmod", "sync", "close"]) wrap(handle, name);
      wrap(handle, "writeFile", (data) => writeSync(handle.fd, halfOf(data)));
      return handle;
    };
    wrap(fs.promises, "open");
  }
  syncBuiltinESMExports();
  const data = "new ".repeat(5000);
  if (form === "sync") writeFileAtomicSync(file, data);
  else await writeFileAtomic(file, data);
`;

const OLD = "old ".repeat(4000);
const NEW = "new ".repeat(5000);

describe.each(["sync", "async"])("a process that stops in the middle of the %s write", (form) => {
  it("leaves the whole old file or the whole new file, for a stop before each operation", { timeout: LIMIT_MS }, async () => {
    const results: string[] = [];
    let halves = 0;
    for (let at = 0; ; at++) {
      writeFileSync(file, OLD);
      const end = await start(CRASH, form, String(at));
      const text = readFileSync(file, "utf8");
      expect([OLD, NEW], `the file after a stop before operation ${at}`).toContain(text);
      results.push(text === OLD ? "old" : "new");
      const others = readdirSync(folder).filter((name) => name !== "data.txt");
      for (const name of others) {
        expect(name).toMatch(/^\.data\.txt\.[0-9a-f]{16}\.tmp$/);
        if (readFileSync(join(folder, name), "utf8") === NEW.slice(0, NEW.length / 2)) halves += 1;
      }
      if (end.code === 0) {
        expect(others).toEqual([]);
        break;
      }
      // The next write does its work, also with the temporary file of the stopped process in the folder
      writeFileAtomicSync(file, "next");
      expect(readFileSync(file, "utf8")).toBe("next");
      for (const name of others) rmSync(join(folder, name));
    }
    // The stops are before and after the rename. One stop is in the middle of the write of the data.
    const renamed = results.indexOf("new");
    expect(results.slice(0, renamed)).toEqual(Array.from({ length: renamed }, () => "old"));
    expect(new Set(results.slice(renamed))).toEqual(new Set(["new"]));
    expect(renamed).toBeGreaterThanOrEqual(6);
    if (!IS_WINDOWS) expect(results.length - renamed).toBeGreaterThanOrEqual(3);
    expect(halves).toBe(1);
  });
});

/** This program writes the file again and again. Each version has one letter, and the two processes have different letters. */
const WRITER = `
  const [url, file, letters, rounds] = process.argv.slice(1);
  const { writeFileAtomic, writeFileAtomicSync } = await import(url);
  for (let n = 0; n < Number(rounds); n += 1) {
    const text = letters[n % letters.length].repeat(200_000 + n);
    const options = { fsync: false, renameRetryMs: ${LIMIT_MS} };
    if (n % 2 === 0) writeFileAtomicSync(file, text, options);
    else await writeFileAtomic(file, text, options);
  }
`;

describe("two processes that write one file", () => {
  it("give a whole version at each read, and leave no temporary file", { timeout: LIMIT_MS }, async () => {
    writeFileSync(file, "o".repeat(200_000));
    let running = true;
    const ends = Promise.all([start(WRITER, "ab", "150"), start(WRITER, "xy", "150")]).finally(() => (running = false));
    const seen = new Set<string>();
    while (running) {
      let text: string;
      try {
        text = await readFile(file, "utf8");
      } catch (error) {
        // Windows can refuse an open for a short time during the rename. A refusal is not a part of a file.
        if (IS_WINDOWS && ["EPERM", "EACCES", "EBUSY"].includes((error as NodeJS.ErrnoException).code ?? "")) continue;
        throw error;
      }
      expect(text.length).toBeGreaterThanOrEqual(200_000);
      expect(text === text[0]!.repeat(text.length)).toBe(true);
      seen.add(text[0]!);
      // A reader that never stops leaves no time for the rename on Windows
      if (IS_WINDOWS) await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(await ends).toEqual([
      { code: 0, signal: null },
      { code: 0, signal: null },
    ]);
    // The reader saw versions of the two processes
    expect([...seen].some((letter) => "ab".includes(letter))).toBe(true);
    expect([...seen].some((letter) => "xy".includes(letter))).toBe(true);
    expect(readdirSync(folder)).toEqual(["data.txt"]);
  });
});

// Only Windows refuses this rename, so only a run on Windows examines the retry here. On each other platform, the first
// rename passes. The tests of atomic-steps.test.ts and atomic-faults.test.ts give the refusal on each platform.
describe("a target that a reader has open", () => {
  it("gets its new content after the reader closes it", { timeout: LIMIT_MS }, async () => {
    writeFileSync(file, OLD);
    const reader = openSync(file, "r");
    const closed = new Promise<void>((resolve) => setTimeout(() => resolve(closeSync(reader)), 200));
    await writeFileAtomic(file, NEW, { renameRetryMs: LIMIT_MS });
    expect(readFileSync(file, "utf8")).toBe(NEW);
    await closed;
    expect(readdirSync(folder)).toEqual(["data.txt"]);
  });
});
