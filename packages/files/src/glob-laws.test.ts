import { runInNewContext } from "node:vm";
import { seedOf } from "@mark1russell7/rigor-generators";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { folderExpression } from "./glob-source.ts";
import { globToRegExp, matchesGlob } from "./glob.ts";
import { compileIgnore } from "./ignore.ts";

/** The laws of the globs on generated patterns: a second plain matcher as the oracle, the groups, the folders of a walk and the time. */

/** The oracle of one name: it tries each length of a star. */
function nameMatches(pattern: string, name: string, dot: boolean, start = true): boolean {
  const char = pattern.charAt(0);
  if (char === "") return name === "";
  const wild = "*?[".includes(char);
  if (wild && start && !dot && name.startsWith(".")) return false;
  if (char === "*") return nameMatches(pattern.slice(1), name, dot, false) || (name !== "" && nameMatches(pattern, name.slice(1), dot, false));
  if (name === "") return false;
  if (char === "?") return nameMatches(pattern.slice(1), name.slice(1), dot, false);
  if (char !== "[") return char === name.charAt(0) && nameMatches(pattern.slice(1), name.slice(1), dot, false);
  const end = pattern.indexOf("]");
  const set = pattern.slice(1, end);
  const inSet = set.startsWith("!") ? !set.includes(name.charAt(0)) : set.includes(name.charAt(0));
  return inSet && nameMatches(pattern.slice(end + 1), name.slice(1), dot, false);
}

/** The oracle of a path: it tries each count of names for a `**`. */
function namesMatch(patterns: readonly string[], names: readonly string[], dot: boolean): boolean {
  const [pattern, ...rest] = patterns;
  if (pattern === undefined) return names.length === 0;
  if (pattern !== "**") return names.length > 0 && nameMatches(pattern, names[0]!, dot) && namesMatch(rest, names.slice(1), dot);
  return namesMatch(rest, names, dot) || (names.length > 0 && (dot || !names[0]!.startsWith(".")) && namesMatch(patterns, names.slice(1), dot));
}

/** A pattern as data: plain parts, and groups of patterns. */
type Pattern = readonly (string | readonly Pattern[])[];

const glob = (pattern: Pattern): string => pattern.map((part) => (typeof part === "string" ? part : `{${part.map(glob).join(",")}}`)).join("");

/** The patterns that a pattern stands for, with one alternative of each group. */
const alternatives = (pattern: Pattern): string[] =>
  pattern.reduce<string[]>((done, part) => done.flatMap((start) => (typeof part === "string" ? [part] : part.flatMap(alternatives)).map((end) => start + end)), [""]);

const part = fc.constantFrom("a", "b", ".", "ab", "*", "*", "?", "/", "/", "**/", "/**", "[ab]", "[!a]", ".a");
const { pattern } = fc.letrec<{ pattern: Pattern; group: readonly Pattern[] }>((tie) => ({
  pattern: fc.array(fc.oneof({ maxDepth: 2 }, { weight: 4, arbitrary: part }, { weight: 1, arbitrary: tie("group") }), { minLength: 1, maxLength: 7 }),
  group: fc.array(tie("pattern"), { minLength: 1, maxLength: 3 }),
}));
const path = fc.array(fc.constantFrom("a", "b", "ab", "ba", "aab", ".a", "c", "abab"), { minLength: 1, maxLength: 5 }).map((names) => names.join("/"));

/** The oracle knows no empty name, and `**` only as a whole segment. */
const inOracle = (one: string): boolean => !/(?:^|\/)(?:\/|$)|[^/]\*\*|\*\*[^/]|^\.\//.test(one);

describe("the globs on generated patterns", () => {
  it("match what the plain matcher matches, and a group matches what one of its alternatives matches", () => {
    const counts = { yes: 0, no: 0, grouped: 0 };
    fc.assert(
      fc.property(pattern, fc.array(path, { minLength: 8, maxLength: 8 }), fc.boolean(), (one, paths, dot) => {
        const all = alternatives(one);
        fc.pre(all.length <= 200 && all.every(inOracle));
        for (const name of paths) {
          const ours = matchesGlob(name, glob(one), { dot });
          expect([glob(one), name, dot, ours]).toEqual([glob(one), name, dot, all.some((alternative) => namesMatch(alternative.split("/"), name.split("/"), dot))]);
          counts[ours ? "yes" : "no"] += 1;
          if (ours && all.length > 1) counts.grouped += 1;
        }
      }),
      { numRuns: 4000, seed: seedOf("globs and the plain matcher") },
    );
    expect(counts.yes).toBeGreaterThan(1000);
    expect(counts.grouped).toBeGreaterThan(50);
  }, 60_000);

  it("match the names of a group of plain texts, with stars before it and after it", () => {
    const one = fc.array(fc.oneof({ weight: 2, arbitrary: fc.constantFrom<Pattern[number]>("a", "b", "*", "*", "/") }, { weight: 2, arbitrary: fc.array(fc.constantFrom("a", "b", "ab", "ba", "aab").map((text) => [text]), { minLength: 1, maxLength: 3 }) }), { minLength: 2, maxLength: 6 });
    let yes = 0;
    fc.assert(
      fc.property(one, fc.array(path, { minLength: 8, maxLength: 8 }), fc.boolean(), (parts, paths, dot) => {
        const all = alternatives(parts);
        fc.pre(all.every(inOracle));
        for (const name of paths) {
          const ours = matchesGlob(name, glob(parts), { dot });
          expect([glob(parts), name, dot, ours]).toEqual([glob(parts), name, dot, all.some((alternative) => namesMatch(alternative.split("/"), name.split("/"), dot))]);
          if (ours) yes += 1;
        }
      }),
      { numRuns: 3000, seed: seedOf("groups of plain texts") },
    );
    expect(yes).toBeGreaterThan(300);
  }, 60_000);

  it("match what one of the alternatives matches with each option, also for the forms that the plain matcher does not know", () => {
    fc.assert(
      fc.property(pattern, path, fc.record({ dot: fc.boolean(), slash: fc.boolean() }), (one, name, options) => {
        const all = alternatives(one);
        fc.pre(all.length <= 200);
        expect([glob(one), matchesGlob(name, glob(one), options)]).toEqual([glob(one), all.some((alternative) => matchesGlob(name, alternative, options))]);
      }),
      { numRuns: 4000, seed: seedOf("groups and their alternatives") },
    );
  }, 60_000);

  it("have each folder above a match in the folders of a walk", () => {
    let matches = 0;
    fc.assert(
      fc.property(pattern, fc.array(path, { minLength: 8, maxLength: 8 }), fc.boolean(), (one, paths, dot) => {
        fc.pre(alternatives(one).length <= 200);
        const folders = folderExpression(glob(one), dot);
        for (const name of paths) {
          if (!matchesGlob(name, glob(one), { dot })) continue;
          matches += 1;
          const names = name.split("/");
          for (let depth = 1; depth < names.length; depth++) expect([glob(one), name, folders.test(names.slice(0, depth).join("/"))]).toEqual([glob(one), name, true]);
        }
      }),
      { numRuns: 4000, seed: seedOf("folders of a walk") },
    );
    expect(matches).toBeGreaterThan(500);
  }, 60_000);
});

describe("the groups of a glob", () => {
  it("find the files of each alternative at the border of a segment", () => {
    const cases: Array<[glob: string, paths: string[]]> = [
      ["{src/,test/}**/*.ts", ["src/x.ts", "src/deep/y.ts", "test/t.ts"]],
      ["{a,**}/b", ["b", "a/b", "x/y/b"]],
      ["{a/,}**/*.ts", ["x.ts", "a/x.ts", "a/b/x.ts"]],
      ["{./src,test}/*.ts", ["src/x.ts", "test/x.ts"]],
      ["src{,/**}", ["src", "src/a/b"]],
      ["*{a,ab}*c", ["abxc", "xaac"]],
      ["{[,x}a]", ["a", "xa]"]],
    ];
    for (const [one, paths] of cases) for (const name of paths) expect([one, name, matchesGlob(name, one)]).toEqual([one, name, true]);
  });

  it("have a limit, because each group multiplies the count of the patterns", () => {
    expect(matchesGlob("abababababab*", `${"{a,b}".repeat(11)}*`)).toBe(true);
    expect(() => globToRegExp("{a,bb}".repeat(40))).toThrow(RangeError);
    expect(globToRegExp("{a,b/}".repeat(12)).test("a".repeat(12))).toBe(true);
    expect(() => globToRegExp(`{a,b/,c}${"{a,b/}".repeat(11)}`)).toThrow(/more than 4096 patterns/);
    expect(globToRegExp("*{a,bb}".repeat(9)).test("ab".repeat(9) + "b")).toBe(true);
    expect(() => globToRegExp("*{a,bb}*".repeat(12))).toThrow(new RangeError("A pattern gives an expression with more than 4096 wildcards."));
    expect(() => globToRegExp("*{a,bb}*".repeat(40))).toThrow(/more than 4096 patterns/);
  });

  it("have no limit for alternatives of one length and for a long list of names", () => {
    expect(globToRegExp("{a,b}*".repeat(40)).test("ab".repeat(40))).toBe(true);
    expect(globToRegExp("{a,b}".repeat(40)).test("ab".repeat(20))).toBe(true);
    const list = `{${Array.from({ length: 9000 }, (_, index) => `n${index}`).join(",")}}*`;
    expect(["n8999x", "n8", "m1", "n"].map((name) => matchesGlob(name, list))).toEqual([true, true, false, false]);
    expect(matchesGlob("n8999.ts", `{${Array.from({ length: 9000 }, (_, index) => `n${index}`).join(",")}}.ts`)).toBe(true);
  });
});

describe("the folders that a pattern needs", () => {
  const read = (one: string, dot = true): string[] => ["a", "b", "a/b", "a/b/c", ".a", "a/.b"].filter((folder) => folderExpression(one, dot).test(folder));

  it("are only the folders on the way to a match", () => {
    expect(read("*.json")).toEqual([]);
    expect(read("a/*.json")).toEqual(["a"]);
    expect(read("*/b/*.json")).toEqual(["a", "b", "a/b", ".a"]);
    expect(read("a/**/x")).toEqual(["a", "a/b", "a/b/c", "a/.b"]);
    expect(read("{*.ts,a/*}")).toEqual(["a"]);
    expect(read("**")).toEqual(["a", "b", "a/b", "a/b/c", ".a", "a/.b"]);
  });

  it("have no dot folder with dot: false, but the ones that the pattern can name", () => {
    expect(read("**/*.json", false)).toEqual(["a", "b", "a/b", "a/b/c"]);
    expect(read("a/**", false)).toEqual(["a", "a/b", "a/b/c"]);
    expect(read("**/.b/x", false)).toContain("a/.b");
  });
});

describe("the time of a match", () => {
  /**
   * The limit for one match. A match takes some milliseconds. With a time that grows with the square of the length, a match of the length
   * `long` takes some minutes, and the limit stops it.
   */
  const LIMIT_MS = 5_000;

  /** This function starts a match that the limit can stop. A test that only reads the clock after the match does not end. */
  const test = (regex: RegExp, name: string): boolean => runInNewContext("regex.test(name)", { regex, name }, { timeout: LIMIT_MS }) as boolean;

  const long = 400_000;

  it("does not grow with a power of the length for a name that almost matches", () => {
    const cases: Array<[glob: string, path: string]> = [
      ["*a*a*a*a*ac", "a".repeat(long)],
      ["*?a?*?a?*?a?*c", "a".repeat(long)],
      ["*[ab]*[ab]*[ab]*[ab]*c", "ab".repeat(long)],
      ["**/a/**/a/**/a/**/a/**/b", "a/".repeat(long) + "c"],
      ["**/**/**/**/**/**/**/**/b", "a/".repeat(long) + "c"],
      ["**/*a*a*/**/*a*a*/**/c", "aaaa/".repeat(long) + "a"],
      ["**/a/**", "a/".repeat(long) + ".a"],
      ["*{a,aa}*{a,aa}*{a,aa}*c", "a".repeat(long)],
      ["{a,aa}{a,aa}{a,aa}{a,aa}{a,aa}{a,aa}{a,aa}c", "a".repeat(long)],
      ["{a,aa,ab}*{b,a}*{a,b}*c", "a".repeat(long)],
      ["{a,a}*{a,a}/".repeat(30) + "c", "aa/".repeat(long)],
      ["{a,aa}*/".repeat(8) + "c", "aaa/".repeat(long)],
    ];
    for (const [one, name] of cases)
      for (const options of [{ dot: true }, { dot: false }, { slash: true }, { slash: true, dot: false }]) test(globToRegExp(one, options), name);
    for (const one of ["*a*a*a*a*ac", "/**/a/**/a/**/a/**/a/**/b", "/*a*a*a/*a*a*ab"]) {
      const regex = compileIgnore(one, "")![0]!.regex;
      expect(test(regex, "a".repeat(long))).toBe(false);
      expect(test(regex, "a/".repeat(long) + "c")).toBe(false);
    }
  }, 60_000);

  it("is short for each generated pattern", () => {
    const long = fc.tuple(fc.constantFrom("a", "ab", "a/", "ab/", "b/a"), fc.constantFrom("", "c", ".a", "/.a")).map(([one, end]) => one.repeat(3000) + end);
    fc.assert(
      fc.property(pattern, long, fc.record({ dot: fc.boolean(), slash: fc.boolean() }), (one, name, options) => {
        fc.pre(alternatives(one).length <= 50);
        test(globToRegExp(glob(one), options), name);
      }),
      { numRuns: 1500, seed: seedOf("time of a match") },
    );
  }, 120_000);
});
