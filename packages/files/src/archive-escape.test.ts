import { linkSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import fc from "fast-check";
import { afterAll, describe, expect, it } from "vitest";

import { ESCAPE_REASONS, findEscapes, listZipEntries, readZipEntries, writeZipEntries, type EscapeEntry } from "./archive.ts";

const file = (name: string): EscapeEntry => ({ name, kind: "file" });
const symlink = (name: string, linkTarget: string): EscapeEntry => ({ name, kind: "symlink", linkTarget });
const hardlink = (name: string, linkTarget: string): EscapeEntry => ({ name, kind: "hardlink", linkTarget });

/** The entries that do not stay inside, as `reason name`. */
const escapes = (...entries: readonly EscapeEntry[]): string[] => findEscapes(entries).map(({ entry, reason }) => `${reason} ${entry.name}`);

describe("findEscapes", () => {
  it.each<[string, readonly EscapeEntry[]]>([
    ["files and folders", [file("a/b.txt"), file("./c"), file("..x/d"), file("a..b"), { name: "./", kind: "directory" }, { name: "e/", kind: "directory" }]],
    ["a link to a file next to it, before and after the file", [symlink("lib.so", "lib.so.1"), symlink("lib.so.1", "lib.so.1.2"), file("lib.so.1.2")]],
    ["a link that goes up and stays inside", [symlink("bin/tool", "../lib/tool.js"), symlink("a/b/c", "../..")]],
    ["a file below a link that stays inside", [symlink("lib", "usr/lib"), file("lib/x")]],
    ["a hard link to a file, also below a link", [file("a/b"), hardlink("c", "a/b"), symlink("d", "a"), hardlink("d/e", "a/b")]],
    ["links in a loop, which no program can follow", [symlink("a", "b"), symlink("b", "a")]],
    ["no entry", []],
  ])("takes %s", (_name, entries) => {
    expect(escapes(...entries)).toEqual([]);
  });

  it.each<[string, readonly EscapeEntry[], readonly string[]]>([
    ["a name out of the folder", [file("../a"), file("a/../../b"), file("a/../b")], ["parent ../a", "parent a/../../b", "parent a/../b"]],
    ["an absolute name", [file("/a"), file("\\a"), file("C:\\a"), file("c:a")], ["absolute /a", "absolute \\a", "absolute C:\\a", "absolute c:a"]],
    ["the separator of Windows", [file("a\\..\\..\\b"), symlink("l", "..\\b")], ["parent a\\..\\..\\b", "target l"]],
    ["dots that Windows removes", [file(".. /a"), file(".../a")], ["parent .. /a", "parent .../a"]],
    ["a zero byte", [file("a\0b"), symlink("l", "a\0b")], ["zero-byte a\0b", "zero-byte l"]],
    ["a link out of the folder", [symlink("l", ".."), file("l/x")], ["target l"]],
    ["an absolute link", [symlink("l", "/etc")], ["absolute l"]],
    ["a hard link out of the folder", [hardlink("h", "../x"), hardlink("i", "/etc/passwd")], ["target h", "absolute i"]],
    ["a link with no known target", [{ name: "l", kind: "symlink" }, symlink("m", ""), { name: "n", kind: "symlink", linkTarget: null }], ["no-target l", "no-target m", "no-target n"]],
    ["a link in place of the folder itself", [symlink("./", "a"), file(".")], ["base ./", "base ."]],
    // Each link stays inside alone. Two of them together go out.
    ["a link below a link", [symlink("a/b/c", "."), symlink("a/b/c/d", "../../..")], ["through-link a/b/c/d"]],
    ["a target with a parent after a link", [symlink("a", "."), symlink("d/b", "../a/../..")], ["through-link d/b"]],
    ["a hard link to a link", [symlink("a/b", "../c"), hardlink("d", "a/b")], ["through-link d"]],
    ["the order in which the link comes last", [symlink("a/b/c/d", "../../.."), symlink("a/b/c", ".")], ["through-link a/b/c/d"]],
  ])("reports %s", (_name, entries, expected) => {
    expect(escapes(...entries)).toEqual(expected);
  });

  it.each<[string, string]>([
    ["the case", "LINK"],
    ["the Unicode form", "Lin\u212a"],
    ["an invisible character", "li\u200cnk"],
    ["the dots at the end", "link. "],
    ["the stream of Windows", "link::$INDEX_ALLOCATION"],
  ])("finds the link when a name is different only in %s", (_name, name) => {
    expect(escapes(symlink("a/link", "."), symlink(`a/${name}/x`, "../.."))).toEqual([`through-link a/${name}/x`]);
  });

  it("takes the entries of the ZIP reader, and gives the same objects back", () => {
    const text = new TextEncoder();
    const bytes = writeZipEntries([{ name: "ok", bytes: text.encode("x") }, { name: "l", kind: "symlink", bytes: text.encode("../../etc") }]);
    const read = readZipEntries(bytes);
    if (!read.ok) throw new Error(read.error.message);
    const found = findEscapes(read.entries);
    expect(found).toHaveLength(1);
    expect(found[0]!.entry).toBe(read.entries[1]);
    expect(ESCAPE_REASONS).toContain(found[0]!.reason);
    // A list has no targets, so the check cannot take its links
    const list = listZipEntries(bytes);
    expect(list.ok && findEscapes(list.entries).map(({ reason }) => reason)).toEqual(["no-target"]);
  });

  it("examines long names and many links in a time that grows with their length", () => {
    const deep = "a/".repeat(50_000);
    const many = Array.from({ length: 20_000 }, (_, i) => symlink(`d/${i}`, `${(i + 1) % 20_000}`));
    expect(escapes(symlink(`${deep}l`, "x"), file(`${deep}f`), ...many)).toEqual([]);
  });

  describe("next to a program that writes each entry with no check", () => {
    const work = mkdtempSync(join(tmpdir(), "escape-"));
    afterAll(() => rmSync(work, { recursive: true, force: true }));

    /** This function writes one entry through each link that is there. It ignores each error, as a careless program does. */
    function write(base: string, entry: EscapeEntry): void {
      const path = `${base}/${entry.name}`;
      try {
        mkdirSync(dirname(path), { recursive: true });
      } catch {
        // The folder is a file, or a link to nothing
      }
      try {
        if (entry.kind === "symlink") symlinkSync(entry.linkTarget!, path);
        else if (entry.kind === "hardlink") linkSync(`${base}/${entry.linkTarget!}`, path);
        else writeFileSync(path, "x");
      } catch {
        // The path is there, or the target is not
      }
    }

    /**
     * This function gives each path below `folder` that is not a folder of the test. It does not go into `base`, and it
     * follows no link: the recursive read of `node:fs` does, and a link to its own folder then has no end.
     */
    function pathsOutside(folder: string): string[] {
      return readdirSync(folder, { withFileTypes: true }).flatMap((found) => {
        if (found.name === "base") return [];
        const path = join(folder, found.name);
        return found.isDirectory() && /^\d+$/.test(found.name) ? pathsOutside(path) : [path];
      });
    }

    /** This function writes the entries to a new folder, and gives the paths that are out of it. */
    let round = 0;
    function writeAll(entries: readonly EscapeEntry[]): string[] {
      const top = join(work, String(round++));
      // The folder is deep, so a path that goes out stays in the folder of the test
      const base = join(top, "1/2/3/4/5/6/7/8/9/10/11/12/base");
      mkdirSync(base, { recursive: true });
      for (const one of entries) write(base, one);
      // A last write below each link shows where the link goes
      for (const one of entries) write(base, file(`${one.name}/probe`));
      const outside = pathsOutside(top);
      rmSync(top, { recursive: true, force: true });
      return outside;
    }

    // Each link stays inside when a program reads it alone
    it.each<[string, readonly EscapeEntry[], string]>([
      ["a target with a parent after a link", [symlink("a/b", ".."), symlink("c", "a/b/..")], "c"],
      ["a link below a link", [symlink("q/z", ".."), symlink("p", "q"), symlink("p/l", "z"), symlink("x", "q/l/..")], "p/l"],
      ["a hard link to a link", [symlink("a/b", ".."), hardlink("b", "a/b")], "b"],
    ])("reports %s, which goes out on a disk", (_name, entries, name) => {
      // A Windows user with no right to make links writes none
      if (process.platform !== "win32") expect(writeAll(entries)).toHaveLength(1);
      expect(escapes(...entries)).toEqual([`through-link ${name}`]);
    });

    it("reports each set that writes a path out of the folder", () => {
      const word = fc.constantFrom("a", "b");
      const folder = fc.array(word, { maxLength: 3 });
      const name = fc.tuple(folder, word).map(([above, last]) => [...above, last].join("/"));
      const any = fc.array(fc.constantFrom("a", "b", "..", "."), { minLength: 1, maxLength: 4 }).map((segments) => segments.join("/"));
      // Such a link stays inside when a program reads it alone. Thus only two links together go out.
      const quiet = fc
        .tuple(folder, word, fc.nat(3), fc.constantFrom("", "a", "b", "a/..", "a/b/../..", "b/a/.."))
        .map(([above, last, ups, rest]) => symlink([...above, last].join("/"), [".", ...above.slice(0, ups).map(() => ".."), rest].join("/")));
      const entry = fc.oneof(
        { weight: 1, arbitrary: name.map(file) },
        { weight: 6, arbitrary: quiet },
        { weight: 3, arbitrary: fc.tuple(name, any).map(([one, target]) => symlink(one, target)) },
        { weight: 2, arbitrary: fc.tuple(name, name).map(([one, target]) => hardlink(one, target)) },
      );
      // A write to the disk of Windows takes much more time
      const numRuns = process.platform === "win32" ? 500 : 4000;
      let taken = 0;
      let wentOut = 0;
      fc.assert(
        fc.property(fc.array(entry, { minLength: 1, maxLength: 6 }), (entries) => {
          const outside = writeAll(entries);
          const found = findEscapes(entries);
          if (found.length === 0) taken++;
          if (outside.length > 0) wentOut++;
          if (found.length === 0) expect(outside).toEqual([]);
        }),
        // The seed is fixed, because the test counts the sets of each side
        { numRuns, seed: 1 },
      );
      // The random sets must reach the two sides. Windows can refuse to make a link.
      expect(taken).toBeGreaterThan(100);
      if (process.platform !== "win32") expect(wentOut).toBeGreaterThan(50);
    }, 60_000);
  });
});
