import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { compileIgnore, isIgnored, isIgnoredPath, type IgnoreRule } from "./ignore.ts";

/** This function compiles rules that the test knows are certain. */
function rulesOf(text: string, base = ""): IgnoreRule[] {
  const rules = compileIgnore(text, base);
  if (rules === null) throw new Error(`the rules are not certain: ${text}`);
  return rules;
}

describe("compileIgnore", () => {
  it("gives null for a rule that it cannot read with certainty", () => {
    expect(compileIgnore("[[:alpha:]]x\n", "")).toBeNull();
    expect(compileIgnore("[abc\n", "")).toBeNull();
    expect(compileIgnore("[a\\b]\n", "")).toBeNull();
    expect(compileIgnore("end\\", "")).toBeNull();
    expect(compileIgnore("end\\/", "")).toBeNull();
    expect(compileIgnore("**\\/a", "")).toBeNull();
  });

  it("removes one carriage return at the end of a line, and keeps each other one", () => {
    // The rule of the GitHub template for the macOS file: the name ends with a carriage return
    for (const text of ["Icon\r\r\n", "Icon[\r]\r\n", "Icon[\r]\n"]) {
      const rules = rulesOf(text);
      expect([text, isIgnored("Icon\r", false, rules), isIgnoredPath("src/components/Icon/index.tsx", false, rules)]).toEqual([text, true, false]);
    }
    for (const text of ["Icon\r\n", "Icon\r", "Icon"]) expect([text, isIgnored("Icon", false, rulesOf(text))]).toEqual([text, true]);
    expect(isIgnored("a\rb", false, rulesOf("a\rb\n"))).toBe(true);
  });

  it("skips one byte order mark, and removes only the spaces at the end that no backslash keeps", () => {
    expect(isIgnored("a", false, rulesOf("\uFEFFa\n"))).toBe(true);
    const cases: Array<[rule: string, name: string]> = [["a  ", "a"], ["a\\  ", "a "], ["a\\\\ ", "a\\"], ["a\t", "a\t"], ["a \t", "a \t"]];
    for (const [rule, name] of cases) expect([rule, isIgnored(name, false, rulesOf(rule))]).toEqual([rule, true]);
    expect(isIgnored("a", false, rulesOf("a\t"))).toBe(false);
  });

  it("reads the sets as git does, also with a range in the wrong order", () => {
    const names = ["a", "b", "c", "d", "-", "]", "x"];
    const read = (set: string): string => names.filter((name) => isIgnored(name, false, rulesOf(set))).join("");
    expect([read("[a-c]"), read("[c-a]"), read("[a-]"), read("[!a-c]"), read("[]a]"), read("[^]a]"), read("[a-c-d]")]).toEqual(["abc", "c", "a-", "d-]x", "a]", "bcd-x", "abcd-"]);
    // A set does not match a `/`, also when its range has one
    expect(isIgnored("a/b", false, rulesOf("/a[+-9]b"))).toBe(false);
    expect(isIgnored("a.b", false, rulesOf("/a[+-9]b"))).toBe(true);
    expect(isIgnored("a/b", false, rulesOf("/a[!x]b"))).toBe(false);
  });

  it("compares the bytes of a name, as git does", () => {
    // The letter has two bytes
    expect(["?", "??", "???", "é", "[é]"].map((rule) => isIgnored("é", false, rulesOf(rule)))).toEqual([false, true, false, true, false]);
  });

  it("reads no rule from blank lines, comments, a lone ! or a lone /", () => {
    expect(rulesOf("\n# a comment\n   \n!\n/\n\r\n")).toEqual([]);
  });

  it("reads the flags of each rule and the folder of its file", () => {
    const [negated, folder, anchored, last] = rulesOf("!keep.log\nbuild/\n/top.txt\ndocs/*.md\r\n", "sub");
    expect(negated).toMatchObject({ negate: true, dirOnly: false, anchored: false, base: "sub" });
    expect(folder).toMatchObject({ negate: false, dirOnly: true, anchored: false });
    expect(anchored).toMatchObject({ anchored: true });
    expect(last).toMatchObject({ anchored: true });
  });
});

describe("isIgnored", () => {
  it("matches a folder rule only for a folder, and lets a deeper rule win", () => {
    const rules = [...rulesOf("dist/\n*.log\n"), ...rulesOf("!keep.log\n", "sub")];
    expect(isIgnored("dist", true, rules)).toBe(true);
    expect(isIgnored("dist", false, rules)).toBe(false);
    expect(isIgnored("sub/a.log", false, rules)).toBe(true);
    expect(isIgnored("sub/keep.log", false, rules)).toBe(false);
    expect(isIgnored("keep.log", false, rules)).toBe(true);
  });

  it("applies the rules of a folder only inside that folder", () => {
    const rules = rulesOf("/only.txt\n", "sub");
    expect(isIgnored("sub/only.txt", false, rules)).toBe(true);
    expect(isIgnored("only.txt", false, rules)).toBe(false);
    expect(isIgnored("subway/only.txt", false, rules)).toBe(false);
  });

  it("reads two stars after a text as one star", () => {
    const rules = rulesOf("a**/b\n");
    expect(["a/b", "ax/b", "ab", "a/c/b"].map((path) => isIgnored(path, false, rules))).toEqual([true, true, false, false]);
  });

  it("reads escapes, ** at the end and the sets of git", () => {
    const rules = rulesOf("\\!bang\n\\#hash\nspace\\ \nlogs/**\nx[^a]z\n[]]y\n");
    expect(isIgnored("!bang", false, rules)).toBe(true);
    expect(isIgnored("#hash", false, rules)).toBe(true);
    expect(isIgnored("space ", false, rules)).toBe(true);
    expect(isIgnored("space", false, rules)).toBe(false);
    expect(isIgnored("logs/a/b.txt", false, rules)).toBe(true);
    expect(isIgnored("logs", true, rules)).toBe(false);
    expect(isIgnored("xbz", false, rules)).toBe(true);
    expect(isIgnored("xaz", false, rules)).toBe(false);
    expect(isIgnored("x/z", false, rules)).toBe(false);
    expect(isIgnored("]y", false, rules)).toBe(true);
  });
});

describe("isIgnoredPath", () => {
  it("ignores each path in an ignored folder, also against a later rule with !", () => {
    const rules = rulesOf("build/\n!build/keep.txt\n");
    expect(isIgnored("build/keep.txt", false, rules)).toBe(false);
    expect(isIgnoredPath("build/keep.txt", false, rules)).toBe(true);
    expect(isIgnoredPath("src/build.txt", false, rules)).toBe(false);
    expect(isIgnoredPath("build", true, rules)).toBe(true);
  });
});

/** The comparison with git needs git. It uses no global or system settings of git. */
const hasGit = ((): boolean => {
  try {
    execFileSync("git", ["--version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

describe.skipIf(!hasGit)("the rules against git check-ignore", () => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "files-ignore-")));
  afterAll(() => rmSync(base, { recursive: true, force: true, maxRetries: 5 }));

  it("ignores the same paths as git check-ignore --no-index", () => {
    const empty = join(base, "empty.gitconfig");
    writeFileSync(empty, "");
    const env = { ...process.env, GIT_CONFIG_GLOBAL: empty, GIT_CONFIG_NOSYSTEM: "1" };
    execFileSync("git", ["init", "-q"], { cwd: base, env });
    const text = ["# a comment", "*.log", "!keep.log", "/top.txt", "build/", "docs/**/*.md", "**/cache", "a?c", "x[0-9]y", "x[!a]z", "lib/*.js", "\\#hash", "space\\ ", "out/", "!out/keep.txt", ""].join("\n");
    writeFileSync(join(base, ".gitignore"), text);
    const paths = [
      "a.log", "sub/b.log", "keep.log", "sub/keep.log", "top.txt", "sub/top.txt", "docs/a.md", "docs/x/y/b.md", "docs/a.txt",
      "cache", "deep/er/cache", "abc", "abbc", "x5y", "xay", "xbz", "xaz", "lib/a.js", "lib/sub/a.js", "#hash", "hash", "space ",
      "build/out.js", "out/keep.txt", "other.txt",
    ];
    let output = "";
    try {
      output = execFileSync("git", ["check-ignore", "--no-index", "--", ...paths], { cwd: base, env, encoding: "utf8" });
    } catch (error) {
      // git check-ignore ends with code 1 when it matches no path.
      output = String((error as { stdout?: unknown }).stdout ?? "");
    }
    const byGit = new Set(output.replace(/\r/g, "").split("\n").filter((line) => line !== ""));
    const rules = rulesOf(text);
    expect(new Set(paths.filter((path) => isIgnoredPath(path, false, rules)))).toEqual(byGit);
  });
});

