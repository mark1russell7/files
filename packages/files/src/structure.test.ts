import { random, seedOf } from "@mark1russell7/rigor-generators";
import { assertPackage, checkClaims, checkPackage, LAWS, type AnyLaw, type Codec, type LawName, type LawReport, type TypeForm } from "@mark1russell7/structures/catalog";
import { describe, expect, it } from "vitest";
import packageJson from "../package.json" with { type: "json" };
import { joinPaths, parentPath, type Path } from "./path.ts";
import * as entry from "./structure.ts";

/** The laws of the type `Path` through the check of the type libraries. Each claimed law has a wrong operation that breaks it. */

const { PATHS, TYPES } = entry;

/** A structure of any level. The wrong operations below change its fields by name. */
type Any = any;

const OPTIONS = { seed: seedOf("files/structure"), samples: 400 };

/** This function gives the report of one claim of a structure. The parts of the structure have their own reports. */
const reportOf = (s: Any, law: string): LawReport => {
  const report = checkClaims(s, OPTIONS).find((found) => found.path === s.name && found.law === law);
  if (report === undefined) throw new Error(`no report of the law ${law}`);
  return report;
};

const change = (s: Any, field: string, apply: Any): Any => ({ ...s, [field]: { ...s[field], apply } });

/** The paths have no number as a step, so this value is not a member of any domain here. */
const LOST = [0];

/** One wrong operation for each law. */
const FAULTS: Readonly<Record<string, (s: Any) => Any>> = {
  closed: (s) => change(s, "op", () => LOST),
  // The join loses the first step of the second path when the first path is empty.
  associative: (s) => change(s, "op", (a: Path, b: Path) => [...b, ...a.slice(1)]),
  leftIdentity: (s) => change(s, "op", (a: Any) => a),
  rightIdentity: (s) => change(s, "op", (_: Any, b: Any) => b),
  reflexive: (s) => change(s, "leq", (a: Path, b: Path) => a.length < b.length),
  // A comparison of the lengths only.
  antisymmetric: (s) => change(s, "leq", (a: Path, b: Path) => a.length <= b.length),
  // A comparison of the first step only.
  transitive: (s) => change(s, "leq", (a: Path, b: Path) => a.length === 0 || b.length === 0 || a[0] === b[0]),
  encodesToJson: (s) => change(s, "encode", () => new Date(0)),
  // A text with no escapes and no steps after the first one.
  decodesBack: (s) => change(s, "encode", (path: Path) => s.encode.apply(path.slice(0, 1))),
  refusesForeign: (s) => change(s, "decode", () => ({ tag: "ok", value: [] })),
  actionClosed: (s) => change(s, "act", () => () => 0),
  actionIdentity: (s) => change(s, "act", () => null),
  // A read that ignores the first step of a path.
  actionAssociative: (s) => change(s, "act", (path: Path, document: unknown) => s.act.apply(path.slice(1), document)),
  mapClosed: (s) => change(s, "map", () => "a"),
  keepsOperations: (s) => change(s, "map", (path: Path) => s.map.apply([...path].reverse())),
  keepsIdentities: (s) => change(s, "map", (path: Path) => `${s.map.apply(path)}/`),
};

const parts: readonly Any[] = TYPES.flatMap((type) => [...type.codecs, ...type.structures, ...type.maps]);
const claims = parts.flatMap((s) => Object.keys(s.claims).map((law) => ({ structure: s.name as string, law, s })));

describe("the claims of the entry", () => {
  it.each(claims)("$structure: $law holds, and it fails for a wrong operation", ({ s, law }) => {
    const report = reportOf(s, law);
    expect(report.failure).toBeNull();
    expect(report.cases).toBeGreaterThan(0);
    const fault = FAULTS[law];
    if (fault === undefined) throw new Error(`no wrong operation for the law ${law}`);
    expect(reportOf(fault(s), law).failure).not.toBeNull();
  });

  it("each wrong operation has a claim that it breaks", () => {
    expect([...new Set(claims.map(({ law }) => law))].sort()).toEqual(Object.keys(FAULTS).sort());
  });

  it("each refuted law fails at its values, and no part claims it", () => {
    const refuted = parts.flatMap((s) => (s.refuted ?? []).map((r: Any) => ({ s, ...r })));
    expect(refuted.map(({ s, law }) => `${s.name}: ${law}`)).toEqual(["paths (join): commutative", "paths (prefix): total"]);
    for (const { s, law, arguments: values } of refuted) {
      const { arity, check }: AnyLaw = LAWS[law as LawName];
      expect(values).toHaveLength(arity);
      // The runner reads a throw as a failed law. This direct call lets a throw fail the test.
      expect(check(s as never, values as never)).toBe(false);
      expect(s.claims).not.toHaveProperty(law);
    }
  });
});

describe("the parent", () => {
  /** A path as its parent and its last step. The way back is the join, so a wrong parent breaks the codec. */
  const parentCodec = (parent: (path: Path) => Path | undefined): Codec<Path> => ({
    level: "codec",
    name: "paths as the parent and the last step",
    carrier: PATHS,
    encode: { name: "split", symbol: "split", arity: 1, apply: (path) => [parent(path) ?? null, path.at(-1) ?? null] },
    decode: {
      name: "join",
      symbol: "join",
      arity: 1,
      apply: (json) => {
        if (!Array.isArray(json) || json.length !== 2) return { tag: "err", error: "not a pair" };
        const [start, last] = json as [Path | null, string | null];
        return { tag: "ok", value: start === null || last === null ? [] : joinPaths(start, [last]) };
      },
    },
    foreign: [null, []],
    claims: { encodesToJson: true, decodesBack: true, refusesForeign: true },
  });
  const failuresOf = (parent: (path: Path) => Path | undefined): readonly string[] => checkClaims(parentCodec(parent), OPTIONS).filter(({ failure }) => failure !== null).map(({ law }) => law);

  it("and the last step give the path again, and two wrong parents do not", () => {
    expect(failuresOf(parentPath)).toEqual([]);
    expect(failuresOf((path) => (path.length === 0 ? undefined : path.slice(1)))).toEqual(["decodesBack"]);
    expect(failuresOf((path) => (path.length < 2 ? undefined : path.slice(0, -1)))).toEqual(["decodesBack"]);
  });
});

describe("the form of a type library", () => {
  // The compiler checks the form: each entry of the list is a `TypeForm`.
  const types: readonly TypeForm<Any>[] = TYPES;

  it("the check of the package finds no problem", () => {
    const manifest = { name: packageJson.name, exports: packageJson.exports, publishConfig: packageJson.publishConfig };
    const report = checkPackage(manifest, entry, OPTIONS);
    expect(() => assertPackage(report)).not.toThrow();
    const { "./structure": _, ...others } = packageJson.exports;
    expect(checkPackage({ ...manifest, exports: others }, entry, OPTIONS).problems).not.toEqual([]);
    expect(report.reports.length).toBeGreaterThanOrEqual(claims.length);
    expect(types.map(({ name }) => name)).toEqual(["Path"]);
  });
});

describe("the samples of the read", () => {
  it("find a value at the join of two paths in many cases, so the law of the read is not empty", () => {
    const { actor, act, carrier } = entry.PATH_READ;
    const r = random("files/structure/documents");
    const found = Array.from({ length: 1000 }, () => {
      const [a, b] = [actor.carrier.sample(r), actor.carrier.sample(r)];
      return a.length > 0 && b.length > 0 && act.apply(joinPaths(a, b), carrier.sample(r)) !== undefined;
    });
    expect(found.filter(Boolean).length).toBeGreaterThan(50);
  });
});
