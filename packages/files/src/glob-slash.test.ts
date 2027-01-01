/** The option `slash` of the globs: a `*` that also matches a `/`, as in the package patterns of pnpm. */

import { seedOf } from "@mark1russell7/rigor-generators";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { globToRegExp, matchesGlob } from "./glob.ts";

/** The reference of this option, with no regular expression: a `*` stands for any text, and each other character is plain text. */
function globMatch(pattern: string, text: string): boolean {
  const parts = pattern.split("*");
  if (parts.length === 1) return pattern === text;
  const first = parts[0] ?? "";
  const last = parts[parts.length - 1] ?? "";
  if (text.length < first.length + last.length || !text.startsWith(first) || !text.endsWith(last)) return false;
  let pos = first.length;
  const end = text.length - last.length;
  for (const p of parts.slice(1, -1)) {
    const i = text.indexOf(p, pos);
    if (i < 0 || i + p.length > end) return false;
    pos = i + p.length;
  }
  return true;
}

const matches = (glob: string, path: string): boolean => matchesGlob(path, glob, { slash: true });

describe("the option slash", () => {
  it("lets a * match a /, and the default does not", () => {
    for (const [glob, path] of [["*", "@scope/name"], ["scripts/*.ts", "scripts/a/b.ts"], ["*/package.json", "packages/a/package.json"]] as const) {
      expect([glob, matches(glob, path), matchesGlob(path, glob), matchesGlob(path, glob, { slash: false })]).toEqual([glob, true, false, false]);
    }
    expect(matches("@scope/*", "@other/name")).toBe(false);
  });

  it("lets a ? and a negated set match a / too", () => {
    expect([matches("a?b", "a/b"), matches("a[!x]b", "a/b"), matches("a[^x]b", "a/b")]).toEqual([true, true, true]);
    expect([matches("a?b", "ab"), matches("a[!x]b", "axb"), matches("a[x]b", "a/b")]).toEqual([false, false, false]);
  });

  it("gives ** no more than the meaning of *", () => {
    expect([matches("a/**", "a/"), matches("a/**", "a/b/c"), matches("**/b", "x/y/b")]).toEqual([true, true, true]);
    // With the default, `a/**` also names `a`, and `**\/b` also names `b`.
    expect([matches("a/**", "a"), matches("**/b", "b")]).toEqual([false, false]);
    expect([matchesGlob("a", "a/**"), matchesGlob("b", "**/b")]).toEqual([true, true]);
  });

  it("works in a group, and with a text of more than one line", () => {
    expect([matches("{a,b}/*", "b/c/d"), matches("{*.ts,x}", "a/b.ts"), matches("*", "a\nb/c")]).toEqual([true, true, true]);
  });

  it("keeps the option dot at the start of a segment", () => {
    const match = (glob: string, path: string): boolean => globToRegExp(glob, { slash: true, dot: false }).test(path);
    expect([match("*.ts", "a/b.ts"), match("a/**", "a/b/c.d"), match("a?b", "a/b"), match("a[!x]b", "a/b")]).toEqual([true, true, true, true]);
    // A wildcard that crosses a `/` does not go into a dot entry.
    expect([match("*.ts", ".a/b.ts"), match("*.ts", "a/.b.ts"), match("a/**", "a/b/.git/config"), match("a?*", "a/.b"), match("a[!x]*", "a/.b")]).toEqual([false, false, false, false, false]);
    expect(match("*/.git/*", "a/b/.git/config")).toBe(true);
  });
});

describe("the option slash and its reference", () => {
  it("agree on each pattern of plain text and *, for generated texts", () => {
    const part = fc.constantFrom("a", "b", "@", "/", "-", ".", "+", "$", "ab", "a/");
    const pattern = fc.array(fc.oneof(part, fc.constant("*")), { maxLength: 7 }).map((parts) => parts.join("")).filter((one) => !one.startsWith("./"));
    let hits = 0;
    fc.assert(
      fc.property(pattern, fc.array(part, { maxLength: 7 }), fc.array(part, { maxLength: 3 }), (glob, other, fill) => {
        // The second text is the pattern with a text for each `*`, so many of the pairs match.
        for (const text of [other.join(""), glob.replaceAll("*", () => fill.join(""))]) {
          const old = globMatch(glob, text);
          hits += Number(old);
          expect([glob, text, matches(glob, text)]).toEqual([glob, text, old]);
        }
      }),
      { numRuns: 2000, seed: seedOf("agree on each pattern of plain text and *") },
    );
    expect(hits).toBeGreaterThan(500);
  });

  it.each([
    ["? is one character, not the text \"?\"", "a?", "ab", true, false],
    ["? is one character, and it matches the text too", "a?", "a?", true, true],
    ["a set is one of its characters", "[ab]", "a", true, false],
    ["a set is not its own text", "[ab]", "[ab]", false, true],
    ["a group is one of its parts", "{a,b}", "a", true, false],
    ["a group is not its own text", "{a,b}", "{a,b}", false, true],
    ["a leading ./ has no effect", "./a*", "a/b", true, false],
    ["a \\ is a /", "a\\*", "a/b", true, false],
  ])("differ in one form: %s", (_form, glob, text, home, reference) => {
    expect([matches(glob, text), globMatch(glob, text)]).toEqual([home, reference]);
  });
});
