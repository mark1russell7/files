import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { findEntries, findEntriesAsync, findFiles, findFilesAsync } from "./walk.ts";
import { toPosix } from "./paths.ts";

/** The ignore patterns of the walks that name a folder itself, with no `/` and no `**` after its name. */

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "files-walk-ignored-"));
  for (const file of ["a/x.ts", "a/gen/x.ts", "a/gen/deep/y.ts", "b/z.ts"]) {
    mkdirSync(join(root, file, ".."), { recursive: true });
    writeFileSync(join(root, file), "");
  }
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

const names = (paths: readonly string[]): string[] => paths.map((path) => toPosix(relative(root, path)));

describe("an ignore pattern that names a folder", () => {
  const options = { include: ["**"], ignore: ["**/gen"] };

  it("leaves out the files at each depth of the folder", async () => {
    expect(names(findFiles({ root, ...options }))).toEqual(["a/x.ts", "b/z.ts"]);
    expect(names(await findFilesAsync({ root, ...options }))).toEqual(["a/x.ts", "b/z.ts"]);
  });

  it("leaves out the folder and its entries", async () => {
    const expected = ["a", "a/x.ts", "b", "b/z.ts"];
    expect(names(findEntries({ root, ...options }).map((entry) => entry.path))).toEqual(expected);
    expect(names((await findEntriesAsync({ root, ...options })).map((entry) => entry.path))).toEqual(expected);
  });

  it.each(["a/gen/", "**/gen/"])("leaves out the folder, and not a file with the same name: %s", async (ignore) => {
    writeFileSync(join(root, "b/gen"), "");
    // The entries also have the folders, so they tell if the walk left out the folder itself
    const expected = ["a", "a/x.ts", "b", "b/gen", "b/z.ts"];
    expect(names(findEntries({ root, include: ["**"], ignore: [ignore] }).map((entry) => entry.path))).toEqual(expected);
    expect(names((await findEntriesAsync({ root, include: ["**"], ignore: [ignore] })).map((entry) => entry.path))).toEqual(expected);
  });

  it("leaves out the contents of a folder, and not the folder itself, for a/gen/*", async () => {
    const options = { root, include: ["a/**"], ignore: ["a/gen/*"] };
    expect(names(findEntries(options).map((entry) => entry.path))).toEqual(["a", "a/gen", "a/x.ts"]);
    expect(names((await findEntriesAsync(options)).map((entry) => entry.path))).toEqual(["a", "a/gen", "a/x.ts"]);
  });

  it("leaves out the folder that the include pattern names", () => {
    expect(names(findEntries({ root, include: ["a/**"] }).map((entry) => entry.path))).toContain("a");
    expect(names(findEntries({ root, include: ["a/**"], ignore: ["a"] }).map((entry) => entry.path))).not.toContain("a");
  });
});
