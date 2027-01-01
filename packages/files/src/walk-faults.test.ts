/**
 * The walks with faults of the file system on each operating system: a folder that the system refuses to read, a folder
 * and a file that go away during the walk, and an error with no code. Mocks of `node:fs` and `node:fs/promises` give
 * the faults, for the sync forms and the async forms.
 */

import type * as fsSync from "node:fs";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import type * as fsPromises from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join, relative, sep } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { findEntries, findEntriesAsync, findFiles, findFilesAsync, walk, type FindOptions, type LeftOut } from "./walk.ts";

/** The errors by the operation and the name of the path, for example `readdir private`. */
const faults = vi.hoisted(() => new Map<string, Error>());

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof fsSync>();
  return {
    ...actual,
    readdirSync: (path: string, options: { withFileTypes: true }) => {
      const error = faults.get(`readdir ${path.split(/[/\\]/).at(-1)}`);
      if (error) throw error;
      return actual.readdirSync(path, options);
    },
    statSync: (path: string, options: { throwIfNoEntry: false }) => {
      const error = faults.get(`stat ${path.split(/[/\\]/).at(-1)}`);
      if (error) throw error;
      return actual.statSync(path, options);
    },
  };
});

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof fsPromises>();
  const failing =
    (op: string, call: (...args: never[]) => Promise<unknown>) =>
    async (...args: [string, ...unknown[]]): Promise<unknown> => {
      const error = faults.get(`${op} ${args[0].split(/[/\\]/).at(-1)}`);
      if (error) throw error;
      return call(...(args as unknown as never[]));
    };
  return { ...actual, readdir: failing("readdir", actual.readdir as never), lstat: failing("lstat", actual.lstat as never), stat: failing("stat", actual.stat as never) };
});

const fault = (code: string): Error => Object.assign(new Error(`${code}: a fault of the test`), { code });

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "files-faults-"));
  for (const name of ["a.txt", "private/b.txt", "z/c.txt"]) {
    mkdirSync(join(root, name, ".."), { recursive: true });
    writeFileSync(join(root, name), "x");
  }
});

afterEach(() => {
  faults.clear();
  rmSync(root, { recursive: true, force: true });
});

const rel = (path: string): string => relative(root, path).split(sep).join("/");
const line = (one: LeftOut): string => `${one.reason} ${rel(one.path)} ${one.code ?? "-"}`;

/** The four forms of a walk with patterns, each with the paths of its result. */
const forms: ReadonlyArray<readonly [string, (options: FindOptions) => Promise<string[]>]> = [
  ["findFiles", async (options) => findFiles(options)],
  ["findFilesAsync", findFilesAsync],
  ["findEntries", async (options) => findEntries(options).map((one) => one.path)],
  ["findEntriesAsync", async (options) => (await findEntriesAsync(options)).map((one) => one.path)],
];

describe.each(forms)("%s", (_name, find) => {
  const files = async (options: Partial<FindOptions> = {}): Promise<string[]> => (await find({ root, include: ["**/*.txt"], ...options })).map(rel);

  it.each(["EACCES", "EPERM", "EIO"])("goes on after the error %s of a folder, and names the folder", async (code) => {
    faults.set("readdir private", fault(code));
    const leftOut: string[] = [];
    expect(await files({ onLeftOut: (one) => leftOut.push(line(one)) })).toEqual(["a.txt", "z/c.txt"]);
    expect(leftOut).toEqual([`unreadable private ${code}`]);
    await expect(files()).rejects.toMatchObject({ code });
  });

  it("takes no other error of a folder for a missing folder, for example a path that is too long", async () => {
    for (const code of ["ENAMETOOLONG", "ELOOP", "EINVAL"]) {
      faults.set("readdir private", fault(code));
      const leftOut: string[] = [];
      expect(await files({ onLeftOut: (one) => leftOut.push(line(one)) })).toEqual(["a.txt", "z/c.txt"]);
      expect(leftOut).toEqual([`unreadable private ${code}`]);
      await expect(files()).rejects.toMatchObject({ code });
    }
  });

  it("names a refused read also when a different pattern skipped the folder", async () => {
    faults.set("readdir private", fault("EACCES"));
    for (const include of [["**/*.txt", "private/*.txt"], ["private/*.txt", "**/*.txt"]]) {
      const leftOut: string[] = [];
      expect(await files({ include, skip: ["private"], onLeftOut: (one) => leftOut.push(line(one)) })).toEqual(["a.txt", "z/c.txt"]);
      expect(leftOut).toEqual(["unreadable private EACCES"]);
    }
  });

  it("names the root when the system refuses its read", async () => {
    faults.set(`readdir ${basename(root)}`, fault("EACCES"));
    const leftOut: string[] = [];
    expect(await files({ onLeftOut: (one) => leftOut.push(line(one)) })).toEqual([]);
    expect(leftOut).toEqual(["unreadable  EACCES"]);
  });

  it("reads the target of a link only for the list, so a refused target does not stop a walk with no list", async () => {
    symlinkSync(join(root, "private"), join(root, "link"), "junction");
    faults.set("stat link", fault("EACCES"));
    const leftOut: string[] = [];
    expect(await files({ onLeftOut: (one) => leftOut.push(line(one)) })).toEqual(["a.txt", "private/b.txt", "z/c.txt"]);
    expect(leftOut).toEqual(["unreadable link EACCES"]);
    expect(await files()).toEqual(["a.txt", "private/b.txt", "z/c.txt"]);
  });

  it("gives no entries for a folder that goes away during the walk", async () => {
    faults.set("readdir private", fault("ENOENT"));
    const leftOut: string[] = [];
    expect(await files({ onLeftOut: (one) => leftOut.push(line(one)) })).toEqual(["a.txt", "z/c.txt"]);
    expect(leftOut).toEqual(["missing private -"]);
    expect(await files()).toEqual(["a.txt", "z/c.txt"]);
  });

  it("throws an error with no code: it is not an answer of the system", async () => {
    faults.set("readdir private", new Error("a fault of the program"));
    await expect(files({ onLeftOut: () => undefined })).rejects.toThrow("a fault of the program");
  });
});

describe("walk", () => {
  const names = async (leftOut?: string[]): Promise<string[]> => {
    const found: string[] = [];
    for await (const entry of walk(root, ["a.txt", "private", "z"], leftOut && { onLeftOut: (one) => leftOut.push(line(one)) })) found.push(entry.name);
    return found;
  };

  it("goes on after a refused read, and throws it when the caller does not ask for the list", async () => {
    faults.set("readdir private", fault("EACCES"));
    faults.set("lstat c.txt", fault("EPERM"));
    const leftOut: string[] = [];
    expect(await names(leftOut)).toEqual(["a.txt", "private", "z"]);
    expect(leftOut).toEqual(["unreadable private EACCES", "unreadable z/c.txt EPERM"]);
    await expect(names()).rejects.toMatchObject({ code: "EACCES" });
  });

  it("leaves out an entry that goes away during the walk", async () => {
    faults.set("readdir private", fault("ENOENT"));
    faults.set("lstat c.txt", fault("ENOENT"));
    const leftOut: string[] = [];
    expect(await names(leftOut)).toEqual(["a.txt", "private", "z"]);
    expect(leftOut).toEqual(["missing private -", "missing z/c.txt -"]);
    expect(await names()).toEqual(["a.txt", "private", "z"]);
  });
});
