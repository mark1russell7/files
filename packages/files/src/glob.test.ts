import { posix } from "node:path";
import { describe, expect, it } from "vitest";
import { globBase, globToRegExp, isGlob, matchesGlob } from "./glob.ts";

const matches = (glob: string, path: string): boolean => globToRegExp(glob).test(path);

// The cases of the copy in ste-lint (src/files.test.ts)
describe("globToRegExp: the cases of ste-lint", () => {
  it("matches *, ** and ?", () => {
    expect(matches("*.md", "README.md")).toBe(true);
    expect(matches("*.md", "docs/a.md")).toBe(false);
    expect(matches("docs/**/*.md", "docs/a.md")).toBe(true);
    expect(matches("docs/**/*.md", "docs/x/y/a.md")).toBe(true);
    expect(matches("**/node_modules/**", "node_modules/a/b.js")).toBe(true);
    expect(matches("**/node_modules/**", "packages/x/node_modules/a.js")).toBe(true);
    expect(matches("**/dist/**", "packages/x/dist/")).toBe(true);
    expect(matches("a?.ts", "ab.ts")).toBe(true);
    expect(matches("a?.ts", "a/.ts")).toBe(false);
    expect(matches("src/**", "src/a/b.ts")).toBe(true);
    expect(matches("a**b", "axxb")).toBe(true);
  });

  it("matches alternatives and character sets", () => {
    expect(matches("packages/*/src/**/*.{ts,tsx}", "packages/lag/src/a/b.tsx")).toBe(true);
    expect(matches("packages/*/src/**/*.{ts,tsx}", "packages/lag/src/a.js")).toBe(false);
    expect(matches("*.{md,{mdx,markdown}}", "a.markdown")).toBe(true);
    expect(matches("file[0-9].md", "file3.md")).toBe(true);
    expect(matches("file[!0-9].md", "file3.md")).toBe(false);
    expect(matches("a{b", "a{b")).toBe(true);
    expect(matches("a[b", "a[b")).toBe(true);
  });

  it("escapes regular expression characters and accepts ./ and backslashes", () => {
    expect(matches("a+b.(c)", "a+b.(c)")).toBe(true);
    expect(matches("./docs\\*.md", "docs/a.md")).toBe(true);
  });

  it("finds the static base folder of a pattern", () => {
    expect(globBase("packages/*/src/**/*.ts")).toBe("packages");
    expect(globBase("docs/**/*.md")).toBe("docs");
    expect(globBase("*.md")).toBe("");
    expect(globBase("./a\\b/*.md")).toBe("a/b");
    expect(isGlob("README.md")).toBe(false);
    expect(isGlob("*.md")).toBe(true);
  });
});

// The three forms where the copy in conventions is wider than the copies in ste-lint and release-train
describe("globToRegExp: the wider forms of conventions", () => {
  it("matches the folder of a/** itself", () => {
    expect(matches("packages/**", "packages")).toBe(true);
    expect(matches("packages/**", "packages/a/b")).toBe(true);
    expect(matches("packages/**", "packagesx")).toBe(false);
  });

  it("matches {a,b} braces", () => {
    expect(matches("{a,b}", "a")).toBe(true);
    expect(matches("{a,b}", "b")).toBe(true);
    expect(matches("{a,b}", "c")).toBe(false);
    expect(matches("{a,b}", "{a,b}")).toBe(false);
  });

  it("matches **/test/** with zero leading segments", () => {
    expect(matches("**/test/**", "test")).toBe(true);
    expect(matches("**/test/**", "test/a")).toBe(true);
    expect(matches("**/test/**", "x/y/test/a")).toBe(true);
    expect(matches("**/test/**", "x/latest/a")).toBe(false);
  });
});

describe("globToRegExp: sets", () => {
  it("reads a brace in a set as a character of the set, not as a group", () => {
    const matched = (glob: string): string[] => ["{", "a", ",", "}", "b", "c"].filter((name) => matchesGlob(name, glob));
    expect(matched("[{a,b}]")).toEqual(["{", "a", ",", "}", "b"]);
  });

  it("does not let a negated set match /", () => {
    expect(matches("a[!b]c", "a/c")).toBe(false);
    expect(matches("a[^b]c", "axc")).toBe(true);
    expect(matches("a[^b]c", "abc")).toBe(false);
  });
});

describe("matchesGlob", () => {
  it("gives the answer of each glob and each option, also for more globs than it keeps", () => {
    for (let turn = 0; turn < 2; turn++)
      for (let index = 0; index < 250; index++) {
        expect(matchesGlob(`.a/${index}`, `*/${index}`)).toBe(true);
        expect(matchesGlob(`.a/${index}`, `*/${index}`, { dot: false })).toBe(false);
        expect(matchesGlob(`a/b/${index}`, `*/${index}`)).toBe(false);
        expect(matchesGlob(`a/b/${index}`, `*/${index}`, { slash: true })).toBe(true);
      }
  });
});

describe("the dot option", () => {
  const cases: Array<[string, string]> = [
    ["*", ".env"],
    ["**", ".github/ci.yml"],
    ["**/*", "a/.env"],
    ["src/*.ts", "src/.hidden.ts"],
    ["?env", ".env"],
    ["[.]env", ".env"],
    ["{*,x}", ".env"],
    ["a/**", "a/.git/x"],
    ["**/x", ".a/x"],
  ];

  it("lets the wildcards match a leading dot by default", () => {
    for (const [glob, path] of cases) expect(matchesGlob(path, glob), `${glob} ${path}`).toBe(true);
  });

  it("keeps the dot entries out of the wildcards with dot: false", () => {
    for (const [glob, path] of cases) expect(matchesGlob(path, glob, { dot: false }), `${glob} ${path}`).toBe(false);
  });

  it("matches a dot entry with dot: false when the pattern segment starts with a dot", () => {
    expect(matchesGlob(".env", ".*", { dot: false })).toBe(true);
    expect(matchesGlob(".github/ci.yml", ".github/**", { dot: false })).toBe(true);
    expect(matchesGlob("a/.env", "**/.env", { dot: false })).toBe(true);
    expect(matchesGlob("a.env", "*.env", { dot: false })).toBe(true);
  });
});

// The globs and paths of the comparison with `node:path`. Each difference is in DIFFERENCES.
const GLOBS = [
  "*", "*.ts", "**", "**/*", "**/*.ts", "src/**", "src/**/*.ts", "packages/*", "packages/**", "**/test/**",
  "**/dist/**", "a/*/c", "a/**/c", "a?c", "{a,b}", "{a,b}/*.ts", "src/{lib,bin}/**/*.{ts,tsx}", "x/{a,{b,c}}",
  "[abc]", "[!abc]", "file[0-9].txt", ".*", "**/.*", ".github/**", "./src/*.ts", "src\\*.ts", "a.b", "a+b",
  "(x)", "**.ts", "a/**b", "{a", "a}", "**/node_modules/**", "*/", "src/*/",
];
const PATHS = [
  "", "a", "b", "c", "x", "a.ts", "src", "src/a.ts", "src/lib/a.ts", "src/lib/a.tsx", "src/bin/x/a.ts", "src/x/a.ts",
  "packages", "packages/a", "packages/a/b", "test", "test/a", "x/test/a", "x/test", "dist/a", "x/dist/a", "a/b/c",
  "a/c", "a/b/d/c", "abc", "a.c", "ac", "a/b", "b/x.ts", "a/x.ts", "d", "/", "file1.txt", "filea.txt", ".env",
  "x/.env", ".github", ".github/workflows/ci.yml", "src/.hidden.ts", "a.b", "a+b", "(x)", "x.ts", "a/xb", "{a",
  "a}", "node_modules/x", "x/node_modules/y", "x/b", "a/", "src/x/", "x/{a", "x/a", "x/c",
];

/**
 * Each difference from `matchesGlob` of `node:path`, on the globs and paths above, with the option `dot` true ("dot") and false ("no dot").
 * They have four causes: `a/**` also names `a`, a path with a `/` at its end is no file path, `**` takes the empty path, and a `./` has no effect.
 */
const DIFFERENCES = [
  "dot \"*\" \"a/\" node=true files=false",
  "dot \"**/*\" \"a/\" node=true files=false",
  "dot \"**/*\" \"src/x/\" node=true files=false",
  "dot \"**/test/**\" \"test\" node=false files=true",
  "dot \"**/test/**\" \"x/test\" node=false files=true",
  "dot \"./src/*.ts\" \"src/.hidden.ts\" node=false files=true",
  "dot \"./src/*.ts\" \"src/a.ts\" node=false files=true",
  "dot \".github/**\" \".github\" node=false files=true",
  "dot \"[abc]\" \"a/\" node=true files=false",
  "dot \"packages/**\" \"packages\" node=false files=true",
  "dot \"src/**\" \"src\" node=false files=true",
  "dot \"{a,b}\" \"a/\" node=true files=false",
  "no dot \"*\" \"a/\" node=true files=false",
  "no dot \"**\" \"/\" node=true files=false",
  "no dot \"**\" \"a/\" node=true files=false",
  "no dot \"**\" \"src/x/\" node=true files=false",
  "no dot \"**/*\" \"a/\" node=true files=false",
  "no dot \"**/*\" \"src/x/\" node=true files=false",
  "no dot \"**/test/**\" \"test\" node=false files=true",
  "no dot \"**/test/**\" \"x/test\" node=false files=true",
  "no dot \"./src/*.ts\" \"src/a.ts\" node=false files=true",
  "no dot \".github/**\" \".github\" node=false files=true",
  "no dot \"[abc]\" \"a/\" node=true files=false",
  "no dot \"packages/**\" \"packages\" node=false files=true",
  "no dot \"src/**\" \"src\" node=false files=true",
  "no dot \"{a,b}\" \"a/\" node=true files=false",
];

describe("the comparison with node:path", () => {
  it("gives the same result, except the listed differences", () => {
    const rows: string[] = [];
    for (const glob of GLOBS) {
      for (const path of PATHS) {
        for (const dot of [true, false]) {
          const [node, files] = [nodeMatch(path, glob, dot), matchesGlob(path, glob, { dot })];
          if (node !== files) rows.push(`${dot ? "dot" : "no dot"} ${JSON.stringify(glob)} ${JSON.stringify(path)} node=${node} files=${files}`);
        }
      }
    }
    expect(rows.sort()).toEqual([...DIFFERENCES].sort());
  });
});

// The match of node:path. It has no option for the dot files, so the trick below hides the dot of each name
const DOT = "\u0001";
function hideDots(path: string): string {
  return path
    .split("/")
    .map((name) => (name.startsWith(".") && name !== "." && name !== ".." ? DOT + name.slice(1) : name))
    .join("/");
}
function nodeMatch(path: string, pattern: string, dot: boolean): boolean {
  return dot ? posix.matchesGlob(hideDots(path), hideDots(pattern)) : posix.matchesGlob(path, pattern);
}
