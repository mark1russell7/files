import { seedOf } from "@mark1russell7/rigor-generators";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { isUnderBase, joinUrlPath, withEndSlash, withoutEndSlash } from "./url-path.ts";

// A long run of slashes. A pattern such as /\/+$/ needs time that grows with the square of its length on `${RUN}x`.
const RUN = "/".repeat(200_000);

// One name of a path, with no slash. The small alphabet makes names that are prefixes of other names, as `a` of `ab`.
const name = fc.string({ unit: fc.constantFrom("a", "b", ".", "-"), minLength: 1, maxLength: 4 });
const names = fc.array(name, { maxLength: 4 });
const slashes = fc.integer({ min: 0, max: 3 }).map((count) => "/".repeat(count));

describe("withoutEndSlash", () => {
  it("removes the slashes at the end", () => {
    expect(withoutEndSlash("/docs/")).toBe("/docs");
    expect(withoutEndSlash("/docs//")).toBe("/docs");
    expect(withoutEndSlash("/docs")).toBe("/docs");
    expect(withoutEndSlash("docs/")).toBe("docs");
  });

  it("gives / for a path of slashes only, and keeps the empty text", () => {
    expect(withoutEndSlash("/")).toBe("/");
    expect(withoutEndSlash("//")).toBe("/");
    expect(withoutEndSlash("")).toBe("");
  });

  it("does not change the slashes at the start or inside", () => {
    expect(withoutEndSlash("//docs/")).toBe("//docs");
    expect(withoutEndSlash("/a//b/")).toBe("/a//b");
  });

  it("reads long runs of slashes", () => {
    expect(withoutEndSlash(`/docs${RUN}`)).toBe("/docs");
    expect(withoutEndSlash(RUN)).toBe("/");
    expect(withoutEndSlash(`${RUN}x`)).toBe(`${RUN}x`);
  });

  it("gives a path that does not end with a slash, unless it is / or empty", () => {
    fc.assert(
      fc.property(fc.string({ unit: fc.constantFrom("/", "a", "b"), maxLength: 12 }), (path) => {
        const result = withoutEndSlash(path);
        expect(withoutEndSlash(result)).toBe(result);
        expect(path.startsWith(result)).toBe(true);
        if (result !== "/" && result !== "") expect(result.endsWith("/")).toBe(false);
      }),
      { seed: seedOf("gives a path that does not end with a slash") },
    );
  });
});

describe("withEndSlash", () => {
  it("adds one slash at the end", () => {
    expect(withEndSlash("/docs")).toBe("/docs/");
    expect(withEndSlash("docs")).toBe("docs/");
  });

  it("keeps one slash at the end, and makes one slash of a run", () => {
    expect(withEndSlash("/docs/")).toBe("/docs/");
    expect(withEndSlash("/docs//")).toBe("/docs/");
  });

  it("gives / for the empty text and for a path of slashes only", () => {
    expect(withEndSlash("")).toBe("/");
    expect(withEndSlash("/")).toBe("/");
    expect(withEndSlash("//")).toBe("/");
  });

  it("reads long runs of slashes", () => {
    expect(withEndSlash(`/docs${RUN}`)).toBe("/docs/");
    expect(withEndSlash(RUN)).toBe("/");
    expect(withEndSlash(`${RUN}x`)).toBe(`${RUN}x/`);
  });

  it("gives a path with exactly one slash at the end", () => {
    fc.assert(
      fc.property(fc.string({ unit: fc.constantFrom("/", "a", "b"), maxLength: 12 }), (path) => {
        const result = withEndSlash(path);
        expect(result.endsWith("/")).toBe(true);
        expect(result.endsWith("//")).toBe(false);
        expect(withEndSlash(result)).toBe(result);
        expect(withEndSlash(withoutEndSlash(path))).toBe(result);
      }),
      { seed: seedOf("gives a path with exactly one slash at the end") },
    );
  });
});

describe("joinUrlPath", () => {
  it("joins with exactly one slash between two parts", () => {
    expect(joinUrlPath("/docs/", "/guide", "start/")).toBe("/docs/guide/start/");
    expect(joinUrlPath("/docs", "guide")).toBe("/docs/guide");
    expect(joinUrlPath("docs//", "//guide")).toBe("docs/guide");
  });

  it("keeps a slash at the start of the first part and at the end of the last part", () => {
    expect(joinUrlPath("/", "docs")).toBe("/docs");
    expect(joinUrlPath("docs", "guide/")).toBe("docs/guide/");
    expect(joinUrlPath("/docs", "/")).toBe("/docs/");
    expect(joinUrlPath("docs")).toBe("docs");
  });

  it("ignores each empty part", () => {
    expect(joinUrlPath("/docs", "", "guide")).toBe("/docs/guide");
    expect(joinUrlPath("", "/docs")).toBe("/docs");
    expect(joinUrlPath("/docs", "")).toBe("/docs");
    expect(joinUrlPath("/docs/", "")).toBe("/docs/");
    expect(joinUrlPath()).toBe("");
    expect(joinUrlPath("", "")).toBe("");
  });

  it("adds no name for a part of slashes only", () => {
    expect(joinUrlPath("/docs", "///", "guide")).toBe("/docs/guide");
    expect(joinUrlPath("/")).toBe("/");
    expect(joinUrlPath("/", "/")).toBe("/");
    expect(joinUrlPath("//", "", "//")).toBe("/");
  });

  it("keeps the slashes inside a part", () => {
    expect(joinUrlPath("/a//b/", "c")).toBe("/a//b/c");
  });

  it("makes one slash of a run at the start, so the result is not a reference to a different host", () => {
    expect(joinUrlPath("//host", "path")).toBe("/host/path");
    expect(joinUrlPath("", "//host/path")).toBe("/host/path");
  });

  it("gives no reference to another host for each text in the parts, with a URL parser as the judge", () => {
    for (const part of ["\\evil.example", "\t/evil.example", "\n\\evil.example", " //evil.example", "\u0000/\\evil.example", "/\r/evil.example"]) {
      for (const parts of [[part], ["/", part], ["/", part, "x"], ["\t", part], [" /", part]]) {
        const result = joinUrlPath(...parts);
        expect(new URL(result, "https://site.example/a/").host, JSON.stringify(parts)).toBe("site.example");
      }
    }
    expect(joinUrlPath("/", "\\evil.example\\x")).toBe("/%5Cevil.example\\x");
    expect(joinUrlPath("/docs", "\\a b")).toBe("/docs/\\a b");
    const text = fc.string({ unit: fc.constantFrom("/", "\\", " ", "\t", "\n", "\r", "\u0000", "\u001f", "a", ".", "@", "?", "#"), maxLength: 6 });
    fc.assert(
      fc.property(fc.array(text, { maxLength: 4 }), (parts) => {
        expect(new URL(joinUrlPath(...parts), "https://site.example/a/").host).toBe("site.example");
      }),
      { numRuns: 3000, seed: seedOf("the host of a join") },
    );
  });

  it("reads long runs of slashes", () => {
    expect(joinUrlPath(`/docs${RUN}`, `${RUN}guide${RUN}`)).toBe("/docs/guide/");
    expect(joinUrlPath(RUN, RUN)).toBe("/");
    expect(joinUrlPath(`${RUN}x`)).toBe("/x");
  });

  it("gives the names with one slash between them, for each decoration of the parts with slashes", () => {
    fc.assert(
      fc.property(fc.array(fc.tuple(slashes, name, slashes), { minLength: 1, maxLength: 4 }), (parts) => {
        const joined = joinUrlPath(...parts.map(([before, text, after]) => `${before}${text}${after}`));
        const lead = parts[0]![0] === "" ? "" : "/";
        const trail = parts.at(-1)![2] === "" ? "" : "/";
        expect(joined).toBe(`${lead}${parts.map(([, text]) => text).join("/")}${trail}`);
      }),
      { seed: seedOf("gives the names with one slash between them") },
    );
  });
});

describe("isUnderBase", () => {
  it("is true for the base and for a path under it at a slash", () => {
    expect(isUnderBase("/docs", "/docs")).toBe(true);
    expect(isUnderBase("/docs/", "/docs")).toBe(true);
    expect(isUnderBase("/docs/x", "/docs")).toBe(true);
    expect(isUnderBase("/docs", "/docs/")).toBe(true);
    expect(isUnderBase("/docs/x", "/docs/")).toBe(true);
    expect(isUnderBase("/docs/x/y", "/docs//")).toBe(true);
  });

  it("is false for a name that only starts with the name of the base", () => {
    expect(isUnderBase("/docs2", "/docs")).toBe(false);
    expect(isUnderBase("/docs2", "/docs/")).toBe(false);
    expect(isUnderBase("/doc", "/docs")).toBe(false);
    expect(isUnderBase("/other/docs", "/docs")).toBe(false);
  });

  it("is true for each path under the root: /, a base of slashes only and the empty base", () => {
    for (const base of ["/", "//", ""]) {
      expect(isUnderBase("/docs/x", base)).toBe(true);
      expect(isUnderBase("/", base)).toBe(true);
      expect(isUnderBase("", base)).toBe(true);
    }
  });

  it("is false for the empty path and for the root under a base that is not the root", () => {
    expect(isUnderBase("", "/docs")).toBe(false);
    expect(isUnderBase("/", "/docs")).toBe(false);
  });

  it("compares the characters exactly", () => {
    expect(isUnderBase("/Docs/x", "/docs")).toBe(false);
    expect(isUnderBase("//docs/x", "/docs")).toBe(false);
    expect(isUnderBase("docs/x", "/docs")).toBe(false);
  });

  it("reads long runs of slashes", () => {
    expect(isUnderBase(`/docs${RUN}x`, `/docs${RUN}`)).toBe(true);
    expect(isUnderBase(`/docs2${RUN}`, `/docs${RUN}`)).toBe(false);
    expect(isUnderBase(`${RUN}x`, RUN)).toBe(true);
  });

  it("is true when the names of the base are the first names of the path", () => {
    fc.assert(
      fc.property(names, names, slashes, slashes, (baseNames, pathNames, baseEnd, pathEnd) => {
        const base = `/${baseNames.join("/")}${baseEnd}`;
        const path = `/${pathNames.join("/")}${pathEnd}`;
        const prefix = baseNames.every((each, index) => pathNames[index] === each) && baseNames.length <= pathNames.length;
        expect(isUnderBase(path, base)).toBe(prefix);
      }),
      { seed: seedOf("is true when the names of the base are the first names of the path") },
    );
  });

  it("is true for each join of the base and more parts", () => {
    fc.assert(
      fc.property(names, slashes, fc.array(fc.tuple(slashes, name, slashes), { maxLength: 3 }), (baseNames, baseEnd, parts) => {
        const base = `/${baseNames.join("/")}${baseEnd}`;
        expect(isUnderBase(joinUrlPath(base, ...parts.map(([before, text, after]) => `${before}${text}${after}`)), base)).toBe(true);
      }),
      { seed: seedOf("is true for each join of the base and more parts") },
    );
  });
});
