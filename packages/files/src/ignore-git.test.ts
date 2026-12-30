import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { seedOf } from "@mark1russell7/rigor-generators";
import { gitFixtures } from "@mark1russell7/rigor-testkit/git-fixture";
import fc from "fast-check";
import { afterAll, describe, expect, it } from "vitest";
import { compileIgnore, isIgnoredPath, type IgnoreRule } from "./ignore.ts";

/**
 * The ignore rules against `git check-ignore`, on generated rules and paths. One start of git reads many cases: each case has a folder of
 * its own in one repository, with a `.gitignore` file and a second one in its folder `a`.
 */

const hasGit = ((): boolean => {
  try {
    execFileSync("git", ["--version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

/**
 * A `**` just after a plain text at the start of a rule, for example `a**\/b`. An older git lets these stars match folders, against its
 * documentation. So with an older git, the comparison leaves out a text that has this form.
 */
const STARS_AFTER_TEXT = /^[^*?[\\\n]*[^*?[\\\n/]\*\*/m;

/** The cases in one start of git. */
const CASES = 12;

/** The folders on the disk of each case. git reads the disk to learn if a path is a folder. Each other path is a file. */
const FOLDERS = ["a", "a/a", "a/b", "a/ab", "b", "b/a", "b/a/b", "ab", "ab/b"];

/** The names of the files. A computer with Windows refuses some of them, also for a file that does not exist. */
const NAMES = ["c", "ba", "aab", "abc", "abab", "a.b", "a+b", "é", "aé", "日", "!a", "#a", "-", "]", "]a", "Icon", "a b", "(", "^", "[a]", "\u0001"].concat(
  process.platform === "win32" ? [] : ["Icon\r", "a ", "a\t", "a\r", "*", "?", "a*b", "a\nb", "\t"],
);

const PATHS = [...FOLDERS, ...["", "a/", "a/b/", "b/a/b/", "c/", "x/a/"].flatMap((folder) => NAMES.map((name) => folder + name))];

const piece = fc.constantFrom(
  ..."aaabbb**//?c.+^#!-](é日\t\r ",
  ...["**", "**/", "/**", "/**/", "a**", "ab", "Icon", "[ab]", "[!a]", "[^b]", "[a-b]", "[b-a]", "[c-a-z]", "[]a]", "[!]a]", "[a-]", "[+-9]", "[/a]", "[é]", "[!é]", "[\r]"],
  // The forms that give null are in the test of compileIgnore. Here, only a rule with a backslash at its end gives it.
  ...["\\*", "\\?", "\\a", "\\[", "\\ ", "\\#", "\\!", "\\\\"],
);
const rule = fc
  .tuple(fc.constantFrom("", "", "", "!", "/", "#"), fc.array(piece, { minLength: 1, maxLength: 5 }), fc.constantFrom("", "", "", "/", " ", "  ", "\t"), fc.constantFrom("\n", "\n", "\r\n", "\r\r\n"))
  .map((parts) => parts.flat().join(""));
const text = fc.tuple(fc.constantFrom("", "", "", "\uFEFF"), fc.array(rule, { minLength: 1, maxLength: 4 }), fc.constantFrom("", "b", "a\r", "*c")).map((parts) => parts.flat().join(""));

describe.skipIf(!hasGit)("the ignore rules and git check-ignore on generated rules and paths", () => {
  const repos = gitFixtures("files-ignore-git-");
  afterAll(() => repos.remove());

  it("ignore the same paths", () => {
    const root = repos.fixture({});
    repos.init(root);
    for (let index = 0; index < CASES; index++) for (const folder of FOLDERS) mkdirSync(join(root, `r${index}`, folder), { recursive: true });
    // No settings of this computer: the file of the user, the file of the system, and the ignore file in the home folder
    const empty = join(root, ".git", "empty.gitconfig");
    writeFileSync(empty, "");
    const env = { ...process.env, GIT_CONFIG_GLOBAL: empty, GIT_CONFIG_NOSYSTEM: "1", XDG_CONFIG_HOME: join(root, ".git"), HOME: join(root, ".git") };
    const ignoredByGit = (paths: readonly string[]): string[] => {
      const run = spawnSync("git", ["-c", "core.ignoreCase=false", "-c", "core.precomposeUnicode=false", "check-ignore", "--no-index", "-z", "--stdin"], { cwd: root, env, input: paths.join("\0"), encoding: "utf8", maxBuffer: 1 << 26 });
      expect([run.stderr, [0, 1].includes(run.status ?? -1)]).toEqual(["", true]);
      return run.stdout.split("\0").filter((path) => path !== "");
    };
    writeFileSync(join(root, "r0", ".gitignore"), "a**/b\n");
    const olderGit = ignoredByGit(["r0/ab"]).length > 0;
    const counts = { older: 0, certain: 0, uncertain: 0, ignored: 0, included: 0 };
    fc.assert(
      fc.property(fc.array(fc.record({ top: text, inner: fc.oneof(fc.constant(""), text) }), { minLength: 1, maxLength: CASES }), (cases) => {
        for (const [index, { top, inner }] of cases.entries()) {
          writeFileSync(join(root, `r${index}`, ".gitignore"), top);
          writeFileSync(join(root, `r${index}`, "a", ".gitignore"), inner);
        }
        const paths = cases.flatMap((_, index) => PATHS.map((path) => `r${index}/${path}`));
        const byGit = new Set(ignoredByGit(paths));
        for (const [index, { top, inner }] of cases.entries()) {
          if (olderGit && (STARS_AFTER_TEXT.test(top) || STARS_AFTER_TEXT.test(inner))) {
            counts.older += 1;
            continue;
          }
          const rules: (IgnoreRule[] | null)[] = [compileIgnore(top, `r${index}`), compileIgnore(inner, `r${index}/a`)];
          if (rules.includes(null)) {
            counts.uncertain += 1;
            continue;
          }
          counts.certain += 1;
          for (const path of PATHS) {
            const ours = isIgnoredPath(`r${index}/${path}`, FOLDERS.includes(path), rules.flat() as IgnoreRule[]);
            counts[ours ? "ignored" : "included"] += 1;
            const git = byGit.has(`r${index}/${path}`);
            if (ours !== git) expect({ top, inner, path, ignored: ours }).toEqual({ top, inner, path, ignored: git });
          }
        }
      }),
      { numRuns: 120, seed: seedOf("ignore rules and git") },
    );
    // The generator gives work to each side: most cases are certain, and the paths fall on the two sides
    expect(counts.certain).toBeGreaterThan(counts.uncertain * 10);
    expect(counts.ignored).toBeGreaterThan(5000);
    expect(counts.included).toBeGreaterThan(5000);
    expect(counts.certain).toBeGreaterThan(counts.older);
  }, 60_000);
});
