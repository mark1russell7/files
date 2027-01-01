/**
 * The entry `/structure` of the package: the type `Path` in the form of a type library. The objects are plain data: the
 * domain, the codecs, the structures and the maps. Each part claims its laws in the field `claims`. The check of
 * `@mark1russell7/structures/catalog` reads the list `TYPES`. This file does not import that package. The build writes
 * one file for each source file, so an import puts a folder `node_modules` into the declarations. A test compares the types.
 *
 * @packageDocumentation
 */
import { ABSOLUTE_POSIX_PATH, DOT_PATH, EMPTY_PATH, isPrefixPath, joinPaths, JSON_POINTER, POSIX_PATH, readPath, URL_PATH, type Path, type PathForm } from "./path.ts";

/** The seeded draws that a sampler reads. A `Random` of `@mark1russell7/rigor-generators` has these methods. */
export interface Draw {
  /** This function gives `true` with the probability `p`. */
  chance(p: number): boolean;
  /** This function gives one value of a list. */
  pick<T>(values: readonly T[]): T;
  /** This function gives an integer from `min` to `max`. */
  int(min: number, max: number): number;
}

/** A set of values, with an exact equality. */
export interface Carrier<T> {
  readonly name: string;
  /** One line that tells which values the set has. */
  readonly description: string;
  readonly exact: true;
  readonly equals: (a: T, b: T) => boolean;
  /** This function tells if a value is a member of the set. */
  readonly contains: (a: T) => boolean;
  /** This function draws a member from a seeded source. */
  readonly sample: (random: Draw) => T;
  /** This function gives the text of a member. Two values with different texts are not equal. */
  readonly show: (a: T) => string;
}

/** A function with its name and its symbol. */
export interface Operation<Arity extends number, F> {
  readonly name: string;
  readonly symbol: string;
  readonly arity: Arity;
  readonly apply: F;
}

/** A law that does not hold, with the values that break it. */
export interface Refutation<T, Law extends string> {
  readonly law: Law;
  readonly arguments: readonly T[];
  readonly note: string;
}

/** The laws that a part claims. */
export type Claims<Law extends string> = Readonly<Record<Law, true>>;

/** A set of values with an associative join and an identity. */
export interface Monoid<T> {
  readonly level: "monoid";
  readonly name: string;
  readonly carrier: Carrier<T>;
  readonly op: Operation<2, (a: T, b: T) => T>;
  readonly identity: { readonly name: string; readonly symbol: string; readonly arity: 0; readonly value: T };
  readonly claims: Claims<"closed" | "associative" | "leftIdentity" | "rightIdentity">;
  readonly refuted?: readonly Refutation<T, "commutative">[];
}

/** A set of values with a partial order. */
export interface Order<T> {
  readonly level: "order";
  readonly name: string;
  readonly carrier: Carrier<T>;
  readonly leq: Operation<2, (a: T, b: T) => boolean>;
  readonly claims: Claims<"reflexive" | "antisymmetric" | "transitive">;
  readonly refuted?: readonly Refutation<T, "total">[];
}

/** A way to JSON and back, with no loss. Each text form of a path is a text. */
export interface Codec<T> {
  readonly level: "codec";
  readonly name: string;
  readonly carrier: Carrier<T>;
  readonly encode: Operation<1, (a: T) => string>;
  readonly decode: Operation<1, (json: unknown) => { readonly tag: "ok"; readonly value: T } | { readonly tag: "err"; readonly error: string }>;
  /** Values that the decoder refuses. */
  readonly foreign: readonly unknown[];
  readonly claims: Claims<"encodesToJson" | "decodesBack" | "refusesForeign">;
}

/** A monoid that acts on a set of points. */
export interface Action<A, P> {
  readonly level: "action";
  readonly name: string;
  readonly carrier: Carrier<P>;
  readonly actor: Monoid<A>;
  readonly act: Operation<2, (a: A, p: P) => P>;
  readonly claims: Claims<"actionClosed" | "actionIdentity" | "actionAssociative">;
}

/** A map from a monoid to a monoid that keeps the join and the identity. */
export interface Homomorphism<A, B> {
  readonly level: "homomorphism";
  readonly name: string;
  readonly carrier: Carrier<A>;
  readonly source: Monoid<A>;
  readonly target: Monoid<B>;
  readonly map: Operation<1, (a: A) => B>;
  readonly claims: Claims<"mapClosed" | "keepsOperations" | "keepsIdentities">;
}

/** The type `Path` with its domain, its codecs, its structures and its maps. */
export interface PathType {
  readonly name: string;
  readonly domain: Carrier<Path>;
  readonly codecs: readonly Codec<Path>[];
  readonly structures: readonly (Monoid<Path> | Order<Path> | Action<Path, unknown>)[];
  readonly maps: readonly Homomorphism<Path, string>[];
}

/** The steps of the samples. They have each special character of each form, the names of a prototype and near misses. */
const STEPS = ["a", "b", "0", "1", "01", "-1", "", ".", "..", "a.b", "a/b", "~", "~1", "~01", "\\", "\\.", "%", "%2F", " ", "?", "#", "é", "😀", "\ud800", "\0", "__proto__", "length"] as const;

const equalPaths = (a: Path, b: Path): boolean => a.length === b.length && a.every((step, at) => step === b[at]);

/** This function gives the domain of the paths that have only steps from `holds`. */
const pathsOf = (name: string, description: string, holds: (step: string) => boolean): Carrier<Path> => {
  const steps = STEPS.filter(holds);
  return {
    name,
    description,
    exact: true,
    equals: equalPaths,
    contains: (path) => Array.isArray(path) && path.every((step) => typeof step === "string" && holds(step)),
    sample: (random) => Array.from({ length: random.int(0, 4) }, () => random.pick(steps)),
    show: (path) => JSON.stringify(path),
  };
};

/** The domain of the paths: the lists of texts. */
export const PATHS: Carrier<Path> = pathsOf("paths", "the lists of steps, and each step is a text", () => true);

/** The paths under the join. The empty path is the identity. The join is not commutative. */
export const PATH_JOIN: Monoid<Path> = {
  level: "monoid",
  name: "paths (join)",
  carrier: PATHS,
  op: { name: "join", symbol: "++", arity: 2, apply: (a, b) => joinPaths(a, b) },
  identity: { name: "empty", symbol: "[]", arity: 0, value: EMPTY_PATH },
  claims: { closed: true, associative: true, leftIdentity: true, rightIdentity: true },
  refuted: [{ law: "commutative", arguments: [["a"], ["b"]], note: "a then b is not b then a" }],
};

/** The paths in the order of the prefixes: `a` is before `b` when `b` starts with the steps of `a`. */
export const PATH_PREFIX: Order<Path> = {
  level: "order",
  name: "paths (prefix)",
  carrier: PATHS,
  leq: { name: "isPrefix", symbol: "≤", arity: 2, apply: isPrefixPath },
  claims: { reflexive: true, antisymmetric: true, transitive: true },
  refuted: [{ law: "total", arguments: [["a"], ["b"]], note: "a and b are not prefixes of each other" }],
};

/** This function gives the codec of a text form. The decoder refuses a text that is not the one text of its path. */
const codecOf = (carrier: Carrier<Path>, { name, format, parse }: PathForm, foreign: readonly unknown[]): Codec<Path> => ({
  level: "codec",
  name: `paths as ${name}`,
  carrier,
  encode: { name: "format", symbol: "format", arity: 1, apply: format },
  decode: {
    name: "parse",
    symbol: "parse",
    arity: 1,
    apply: (json) => {
      if (typeof json !== "string") return { tag: "err", error: `${name}: the value is not a text` };
      const parsed = parse(json);
      return parsed.tag === "err" || format(parsed.value) === json ? parsed : { tag: "err", error: `${name}: this is not the one text of the path` };
    },
  },
  foreign,
  claims: { encodesToJson: true, decodesBack: true, refusesForeign: true },
});

/** This function gives the domain of the paths that a form holds. */
const heldBy = ({ name, holds }: PathForm): Carrier<Path> => pathsOf(`paths of ${name}`, `the paths with a text in the form ${name}`, holds);

/** A path as a JSON Pointer. */
export const PATH_JSON_POINTER: Codec<Path> = codecOf(PATHS, JSON_POINTER, ["a", "a/b", "/~", "/~2", "/a~", 0, null, ["a"]]);
/** A path as a dot path. */
export const PATH_DOT: Codec<Path> = codecOf(heldBy(DOT_PATH), DOT_PATH, [".", "a.", ".a", "a..b", "\\", "a\\b", "a\\", 0, null]);
/** A path as the path of a URL. */
export const PATH_URL: Codec<Path> = codecOf(heldBy(URL_PATH), URL_PATH, ["", "a", "//a", "/a/", "/..", "/%2E", "/%2e%2E/a", "/%", "/%ff", "/a?b", "/a#b", "/a\\b", "/a b", "/%2f", "/%61", 0, null]);
/** A path as a relative file path of a POSIX system. */
export const PATH_POSIX: Codec<Path> = codecOf(heldBy(POSIX_PATH), POSIX_PATH, ["", "/", "/a", "a/", "a//b", "./a", "..", "a/../b", "a\0", 0, null]);
/** A path as an absolute file path of a POSIX system. */
export const PATH_ABSOLUTE_POSIX: Codec<Path> = codecOf(heldBy(ABSOLUTE_POSIX_PATH), ABSOLUTE_POSIX_PATH, ["", ".", "a", "//", "//a", "/a/", "/.", "/../a", 0, null]);

/** A value of a document: JSON, or `undefined` for a place with no value. */
type Value = unknown;

/** The keys of the sample documents. They have near misses of an index, and the names of a list and of a prototype. */
const KEYS = ["a", "a", "0", "0", "1", "01", "length", "__proto__"] as const;

/** The documents of the read: JSON values, and `undefined`. */
const DOCUMENTS: Carrier<Value> = {
  name: "documents",
  description: "the JSON values, and undefined for a place with no value",
  exact: true,
  equals: (a, b) => showDocument(a) === showDocument(b),
  contains: (value) => value === undefined || JSON.stringify(value) !== undefined,
  sample: (random) => {
    const make = (depth: number): Value => {
      if (depth === 0 || random.chance(0.1)) return random.pick([null, true, 1, "a"]);
      const count = random.int(1, 3);
      if (random.chance(0.4)) return Array.from({ length: count }, () => make(depth - 1));
      // Each object has the two keys that the sample paths have most, so a read goes down many levels.
      return Object.fromEntries(["a", "0", ...Array.from({ length: count }, () => random.pick(KEYS))].map((key) => [key, make(depth - 1)]));
    };
    return random.chance(0.05) ? undefined : make(4);
  },
  show: (value) => showDocument(value),
};

/** This function gives the text of a document. The order of the keys is part of the text. */
function showDocument(value: Value): string {
  return value === undefined ? "undefined" : JSON.stringify(value);
}

/**
 * The paths under the join in the opposite order. A read does the first step of a path first, so it is an action of this
 * monoid. The samples are short paths with the keys of the sample documents, so that many reads find a value.
 */
export const PATH_JOIN_OPPOSITE: Monoid<Path> = {
  ...PATH_JOIN,
  name: "paths (join, opposite)",
  carrier: { ...PATHS, name: "paths in documents", sample: (random) => Array.from({ length: random.int(0, 2) }, () => random.pick(KEYS)) },
  op: { name: "join after", symbol: "++ᵒ", arity: 2, apply: (a, b) => joinPaths(b, a) },
};

/** The read of a document at a path. The read at a join is the same as two reads, one after the other. */
export const PATH_READ: Action<Path, Value> = {
  level: "action",
  name: "read at a path",
  carrier: DOCUMENTS,
  actor: PATH_JOIN_OPPOSITE,
  act: { name: "read", symbol: "@", arity: 2, apply: (path, document) => readPath(document, path) },
  claims: { actionClosed: true, actionIdentity: true, actionAssociative: true },
};

/** The JSON Pointers under the join of texts. */
const POINTER_TEXT_JOIN: Monoid<string> = {
  level: "monoid",
  name: "JSON Pointers (join)",
  carrier: {
    name: "JSON Pointers",
    description: "the texts that are JSON Pointers",
    exact: true,
    equals: (a, b) => a === b,
    contains: (text) => JSON_POINTER.parse(text).tag === "ok",
    sample: (random) => JSON_POINTER.format(PATHS.sample(random)),
    show: (text) => JSON.stringify(text),
  },
  op: { name: "concat", symbol: "+", arity: 2, apply: (a, b) => a + b },
  identity: { name: "empty", symbol: '""', arity: 0, value: "" },
  claims: { closed: true, associative: true, leftIdentity: true, rightIdentity: true },
};

/** The map from a path to its JSON Pointer. The pointer of a join is the two pointers, one after the other. */
export const PATH_TO_POINTER: Homomorphism<Path, string> = {
  level: "homomorphism",
  name: "paths → JSON Pointers",
  carrier: PATHS,
  source: PATH_JOIN,
  target: POINTER_TEXT_JOIN,
  map: { name: "format", symbol: "format", arity: 1, apply: JSON_POINTER.format },
  claims: { mapClosed: true, keepsOperations: true, keepsIdentities: true },
};

/** The types of this library. The check of a package reads this list. */
export const TYPES: readonly PathType[] = [
  {
    name: "Path",
    domain: PATHS,
    codecs: [PATH_JSON_POINTER, PATH_DOT, PATH_URL, PATH_POSIX, PATH_ABSOLUTE_POSIX],
    structures: [PATH_JOIN, PATH_PREFIX, PATH_READ],
    maps: [PATH_TO_POINTER],
  },
];
