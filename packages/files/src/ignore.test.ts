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

