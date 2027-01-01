import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { gitFixtures } from "@mark1russell7/rigor-testkit/git-fixture";
import { afterAll, describe, expect, it } from "vitest";

import { globBase, globToRegExp, matchesGlob } from "./glob.ts";
import { compileIgnore, isIgnored, isIgnoredPath } from "./ignore.ts";

/** The forms of a glob that are rare: sets, characters of more than one code unit, groups in groups, and the forms with no special meaning. */

/** This function gives the names that the glob matches. */
const matched = (glob: string, names: readonly string[]): string[] => names.filter((name) => matchesGlob(name, glob));

describe("a set", () => {
  const NAMES = ["a", "b", "z", "-", "]", "^", "!", "\\", "[", "a]"];

  it.each<[glob: string, names: string[]]>([
    ["[]a]", ["a", "]"]],
    ["[!]a]", ["b", "z", "-", "^", "!", "\\", "["]],
    ["[a-]", ["a", "-"]],
    ["[-a]", ["a", "-"]],
    ["[a^]", ["a", "^"]],
    ["[a!]", ["a", "!"]],
    ["[[]", ["["]],
    ["[a-b]", ["a", "b"]],
    // A range in the wrong order has its first character, as in git
    ["[z-a]", ["z"]],
    ["[z-ab]", ["b", "z"]],
    ["[z-a]]", []],
  ])("%s has its characters and no others", (glob, names) => {
    expect(matched(glob, NAMES)).toEqual(names);
  });

  it("with no end is plain text", () => {
    expect(matched("[", ["[", "a"])).toEqual(["["]);
    expect(matched("[]", ["[]", "]"])).toEqual(["[]"]);
    expect(matched("[!]", ["[!]", "a"])).toEqual(["[!]"]);
  });
});

describe("a character of two code units", () => {
  it("is one character for ?, for a set and for a range", () => {
    expect(matched("?", ["😀", "😀😀", "a"])).toEqual(["😀", "a"]);
    expect(matched("[😀b]", ["😀", "😁", "b", "\ud83d"])).toEqual(["😀", "b"]);
    expect(matched("[😀-😂]", ["😀", "😁", "😂", "😃"])).toEqual(["😀", "😁", "😂"]);
    expect(matched("[!😀]", ["😀", "😁"])).toEqual(["😁"]);
    expect(matchesGlob("x/😀", "?/?", { slash: true })).toBe(true);
  });
});

describe("a * that is a full segment", () => {
  it("has one character or more", () => {
    expect(matched("a/*", ["a/", "a/b", "a"])).toEqual(["a/b"]);
    expect(matched("*/b", ["/b", "a/b"])).toEqual(["a/b"]);
    expect(matched("a/b*", ["a/b", "a/bc"])).toEqual(["a/b", "a/bc"]);
    expect(globToRegExp("*", { dot: false }).test(".a")).toBe(false);
  });
});

describe("the groups in groups", () => {
  const nested = (levels: number): string => `${"{".repeat(levels)}a,b${"}".repeat(levels)}`;

  it("have a limit of 100 levels, and more of them are an error and no long time", () => {
    expect(matched(nested(100), ["a", "b", "c"])).toEqual(["a", "b"]);
    expect(() => globToRegExp(nested(101))).toThrow(RangeError);
    expect(() => globToRegExp(nested(50_000))).toThrow(/more than 100 levels/);
    // A brace with no end is plain text
    expect(globToRegExp("{".repeat(200)).test("{".repeat(200))).toBe(true);
  });
});

// The README has this list. A caller that needs one of these forms cannot use the home for it
describe("the forms with no special meaning", () => {
  it.each<[form: string, glob: string, names: string[], result: string[]]>([
    ["a ! before a pattern", "!a", ["!a", "b"], ["!a"]],
    ["an extended glob", "@(a|b)", ["a", "@(a|b)"], ["@(a|b)"]],
    ["a range in a group", "{1..3}", ["2", "1..3"], ["1..3"]],
    ["a group with one alternative", "{a}", ["a", "{a}"], ["a"]],
    ["a class", "[[:alpha:]]", ["b", "a]", ":]", "b]"], ["a]", ":]"]],
    ["an empty segment", "a//b", ["a/b", "a//b"], ["a//b"]],
  ])("keep their text: %s", (_form, glob, names, result) => {
    expect(matched(glob, names)).toEqual(result);
  });
});

describe("globBase", () => {
  it("is the top for a pattern that starts at the top", () => {
    expect(["/*.ts", "/**", "/a/*.ts", "*.ts", "a/*.ts"].map(globBase)).toEqual(["/", "/", "/a", "", "a"]);
  });
});

describe("the option ignoreCase of the ignore rules", () => {
  const RULES = "build/\n*.LOG\n/Src/[a-f]x\nÉ.txt\n?O\nDocs/**/Old\n!Keep.log\n[!A-C]y\n";
  const PATHS = ["build/a", "Build/a", "BUILD", "a.log", "a.Log", "src/Bx", "SRC/Gx", "é.txt", "É.TXT", "éo", "xO", "docs/x/OLD", "keep.LOG", "ay", "Ay", "dy", "DY", "x/keep.log"];
  const FOLDERS = ["docs", "docs/x", "x"];

  const ignored = (ignoreCase: boolean): string[] => {
    const rules = compileIgnore(RULES, "", { ignoreCase });
    return rules === null ? [] : PATHS.filter((path) => isIgnoredPath(path, FOLDERS.includes(path), rules));
  };
  const repos = gitFixtures("files-ignore-case-");
  afterAll(() => repos.remove());

  it.skipIf(spawnSync("git", ["--version"]).status !== 0).each([true, false])("gives the paths that git ignores with core.ignoreCase=%s", (ignoreCase) => {
    const root = repos.fixture({});
    repos.init(root);
    for (const folder of FOLDERS) mkdirSync(join(root, folder), { recursive: true });
    writeFileSync(join(root, ".gitignore"), RULES);
    const run = spawnSync("git", ["-c", `core.ignoreCase=${ignoreCase}`, "check-ignore", "--no-index", "-z", "--stdin"], { cwd: root, input: PATHS.join("\0"), encoding: "utf8" });
    expect(run.stderr).toBe("");
    expect(ignored(ignoreCase)).toEqual(run.stdout.split("\0").filter((path) => path !== ""));
  });

  it("changes the letters A to Z only, as git does", () => {
    const rules = compileIgnore("Build\né\n", "", { ignoreCase: true })!;
    expect(["BUILD", "é", "É"].map((name) => isIgnored(name, false, rules))).toEqual([true, true, false]);
    // With the default, each letter has its case
    expect(isIgnored("BUILD", false, compileIgnore("Build\n", "")!)).toBe(false);
  });

  it("gives null for a set with a capital letter out of a range, because git matches no name with that letter", () => {
    const certain = (rule: string): boolean => compileIgnore(rule, "", { ignoreCase: true }) !== null;
    expect(["[A]x", "[!aB]x", "[C-A]x", "[a-cD]x"].map(certain)).toEqual([false, false, false, false]);
    expect(["[a]x", "[A-C]x", "[!A-Ca-c]x", "[c-A]x", "Ax"].map(certain)).toEqual([true, true, true, true, true]);
    expect(compileIgnore("[A]x", "")).not.toBeNull();
  });

  it("applies to the folder of the rules too", () => {
    const rules = compileIgnore("x\n", "Packages/Éa", { ignoreCase: true })!;
    expect(["packages/Éa/X", "packages/éa/x", "packages/Éab/x", "x"].map((path) => isIgnored(path, false, rules))).toEqual([true, false, false, false]);
    expect(isIgnored("packages/Éa/x", false, compileIgnore("x\n", "Packages/Éa")!)).toBe(false);
  });
});
