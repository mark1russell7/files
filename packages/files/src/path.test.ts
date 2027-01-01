import { seedOf } from "@mark1russell7/rigor-generators";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { ABSOLUTE_POSIX_PATH, DOT_PATH, EMPTY_PATH, isPrefixPath, joinPaths, JSON_POINTER, parentPath, POSIX_PATH, readPath, URL_PATH, type PathForm } from "./path.ts";
import { joinUrlPath } from "./url-path.ts";

/** The examples of the forms, and the laws of the forms on texts of any characters. The laws of the type are in structure.test.ts. */

const OPTIONS = { seed: seedOf("files/path"), numRuns: 500 };
const FORMS: readonly PathForm[] = [JSON_POINTER, DOT_PATH, URL_PATH, POSIX_PATH, ABSOLUTE_POSIX_PATH];

/** A step of any characters, also half of a surrogate pair, and the special characters of the forms more often. */
const step = fc.oneof(fc.string({ unit: "binary", maxLength: 6 }), fc.string({ unit: fc.constantFrom("~", "0", "1", "/", "\\", ".", "%", "a", "\ud83d", "\0"), maxLength: 6 }));
const path = fc.array(step, { maxLength: 5 });
const pathOf = (form: PathForm): fc.Arbitrary<string[]> => fc.array(step.filter(form.holds), { maxLength: 5 });

const errorOf = (form: PathForm, text: string): string => {
  const parsed = form.parse(text);
  if (parsed.tag === "ok") throw new Error(`${form.name} reads ${JSON.stringify(text)}`);
  return parsed.error;
};

describe("the paths", () => {
  it("joins the steps in order, and no argument gives the empty path", () => {
    expect(joinPaths(["users"], [], ["0", "name"])).toEqual(["users", "0", "name"]);
    expect(joinPaths()).toEqual(EMPTY_PATH);
  });

  it("the parent of a path with one more step is the path, and the empty path has no parent", () => {
    fc.assert(
      fc.property(path, step, (a, last) => {
        expect(parentPath(joinPaths(a, [last]))).toEqual(a);
      }),
      OPTIONS,
    );
    expect(parentPath(EMPTY_PATH)).toBeUndefined();
  });

  it("a path is a prefix of each join that starts with it, and of no other path", () => {
    fc.assert(
      fc.property(path, path, (a, b) => {
        expect(isPrefixPath(a, joinPaths(a, b))).toBe(true);
        expect(isPrefixPath(a, b)).toBe(JSON.stringify(joinPaths(a, b.slice(a.length))) === JSON.stringify(b));
      }),
      OPTIONS,
    );
    expect(isPrefixPath(["doc"], ["docs"])).toBe(false);
    expect(isPrefixPath(["a", "b"], ["a"])).toBe(false);
  });
});

describe("the read of a document", () => {
  const document = { users: [{ name: "Ada", "a/b": 0 }], empty: { "": null } };

  it.each([
    [[], document],
    [["users", "0", "name"], "Ada"],
    [["users", "0", "a/b"], 0],
    [["empty", ""], null],
    [["users", "1"], undefined],
    [["users", "00"], undefined],
    [["users", "-"], undefined],
    [["users", "length"], undefined],
    [["users", "0", "name", "0"], undefined],
    [["empty", "", "x"], undefined],
    [["constructor"], undefined],
    [["__proto__", "toString"], undefined],
  ])("%j", (at, value) => {
    expect(readPath(document, at)).toEqual(value);
  });

  it("reads the same value as JSON.parse gives for each place", () => {
    const places = (value: unknown, at: readonly string[]): (readonly [readonly string[], unknown])[] => [
      [at, value],
      ...(typeof value === "object" && value !== null ? Object.entries(value).flatMap(([key, part]) => places(part, [...at, key])) : []),
    ];
    fc.assert(
      fc.property(fc.jsonValue({ maxDepth: 3 }), (value) => {
        for (const [at, part] of places(value, [])) expect(readPath(value, at)).toBe(part);
      }),
      OPTIONS,
    );
  });
});

describe("the forms", () => {
  it.each([
    [JSON_POINTER, [], ""],
    [JSON_POINTER, [""], "/"],
    [JSON_POINTER, ["a/b", "m~n", "~1"], "/a~1b/m~0n/~01"],
    [DOT_PATH, [], ""],
    [DOT_PATH, ["users", "0", "name"], "users.0.name"],
    [DOT_PATH, ["a.b", "c\\", "d"], "a\\.b.c\\\\.d"],
    [URL_PATH, [], "/"],
    [URL_PATH, ["docs", "a b", "c/d", "é"], "/docs/a%20b/c%2Fd/%C3%A9"],
    [POSIX_PATH, [], "."],
    [POSIX_PATH, ["src", "index.ts"], "src/index.ts"],
    [ABSOLUTE_POSIX_PATH, [], "/"],
    [ABSOLUTE_POSIX_PATH, ["etc", "hosts"], "/etc/hosts"],
  ] as const)("$name: %j is %j", (form, steps, text) => {
    expect(form.format(steps)).toBe(text);
    expect(form.parse(text)).toEqual({ tag: "ok", value: steps });
  });

  it.each(FORMS)("$name: each path of its steps goes to text and back", (form) => {
    fc.assert(
      fc.property(pathOf(form), (steps) => {
        expect(form.parse(form.format(steps))).toEqual({ tag: "ok", value: steps });
      }),
      OPTIONS,
    );
  });

  it.each(FORMS)("$name: format and parse refuse the same steps, and parse never throws", (form) => {
    fc.assert(
      fc.property(path, step, (steps, text) => {
        if (steps.every(form.holds)) form.format(steps);
        else expect(() => form.format(steps)).toThrow(RangeError);
        const parsed = form.parse(text);
        if (parsed.tag === "ok") expect(parsed.value.every(form.holds)).toBe(true);
      }),
      OPTIONS,
    );
  });

  it.each([JSON_POINTER, DOT_PATH, POSIX_PATH, ABSOLUTE_POSIX_PATH])("$name: a text that parse accepts is the one text of its path", (form) => {
    fc.assert(
      fc.property(fc.string({ unit: fc.constantFrom("/", "~", "0", "1", "\\", ".", "a"), maxLength: 8 }), (text) => {
        const parsed = form.parse(text);
        if (parsed.tag === "ok") expect(form.format(parsed.value)).toBe(text);
      }),
      OPTIONS,
    );
  });

  it("URL path: a URL parser does not change the text, and a join of texts is a join of paths", () => {
    fc.assert(
      fc.property(pathOf(URL_PATH), pathOf(URL_PATH), (a, b) => {
        const text = URL_PATH.format(a);
        expect(new URL(text, "https://example.com").pathname).toBe(text);
        expect(joinUrlPath(text, URL_PATH.format(b)).replace(/(?<=.)\/$/, "")).toBe(URL_PATH.format(joinPaths(a, b)));
      }),
      OPTIONS,
    );
  });

  it("URL path: parse reads each escape of a step, and a character that a URL parser does not escape", () => {
    expect(URL_PATH.parse("/%61%2fb/c:d@é")).toEqual({ tag: "ok", value: ["a/b", "c:d@é"] });
  });

  it("tells the cause of each refusal, with the name of the form", () => {
    expect([errorOf(JSON_POINTER, "a"), errorOf(JSON_POINTER, "/~2"), errorOf(DOT_PATH, "a\\b"), errorOf(DOT_PATH, "a..b")]).toEqual([
      "JSON Pointer: the text does not start with a slash",
      "JSON Pointer: a ~ has no 0 or 1 after it",
      "dot path: a backslash has no dot and no backslash after it",
      'dot path: the step "" is not permitted',
    ]);
    expect([errorOf(URL_PATH, "a"), errorOf(URL_PATH, "/a?b"), errorOf(URL_PATH, "/%"), errorOf(URL_PATH, "/%2E%2e")]).toEqual([
      "URL path: the text does not start with a slash",
      "URL path: the text has a character that is not in the path of a URL",
      "URL path: a percent escape is not correct",
      'URL path: the step ".." is not permitted',
    ]);
    expect([errorOf(POSIX_PATH, ""), errorOf(POSIX_PATH, "/a"), errorOf(ABSOLUTE_POSIX_PATH, "a")]).toEqual([
      "POSIX path: the text is empty",
      'POSIX path: the step "" is not permitted',
      "absolute POSIX path: the text does not start with a slash",
    ]);
    expect(() => POSIX_PATH.format(["a", ".."])).toThrow('POSIX path: the form has no text for the step ".."');
  });
});
