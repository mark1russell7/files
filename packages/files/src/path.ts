/**
 * A path as a list of steps, with one join for each text form. A place in a document, the path of a URL and the path of
 * a file are all lists of steps. The paths are a free monoid: the join puts two lists together, and the empty path changes
 * nothing.
 *
 * A `PathForm` goes from a path to one text form and back. The forms are `JSON_POINTER`, `DOT_PATH`, `URL_PATH`,
 * `POSIX_PATH` and `ABSOLUTE_POSIX_PATH`. The entry imports no module, so a browser can load it.
 */

/** A path: a list of steps. Each step is a text. An index of a list is a step too, for example `"0"`. */
export type Path = readonly string[];

/** The result of `parse`. It has the form of `Result` of `@mark1russell7/optional`. */
export type ParsedPath = { readonly tag: "ok"; readonly value: Path } | { readonly tag: "err"; readonly error: string };

/** One text form of the paths. `parse(format(path))` gives `path` again. */
export interface PathForm {
  /** The name of the form, for a message. */
  readonly name: string;
  /** This function tells if the form has a text for the step. */
  readonly holds: (step: string) => boolean;
  /**
   * This function gives the text of a path.
   *
   * @throws {RangeError} The form has no text for a step of the path.
   */
  readonly format: (path: Path) => string;
  /** This function reads the path of a text. A text that is not in the form gives an error and no throw. */
  readonly parse: (text: string) => ParsedPath;
}

/** The path with no steps. It changes no path in a join. */
export const EMPTY_PATH: Path = Object.freeze([]);

/**
 * This function joins paths: the steps of the first path, then the steps of the next one. With no argument, it gives the
 * empty path.
 *
 * @example
 * ```ts
 * joinPaths(["users"], ["0", "name"]); // ["users", "0", "name"]
 * ```
 */
export function joinPaths(...paths: readonly Path[]): Path {
  return paths.flat();
}

/** This function gives the path with no last step. The empty path has no parent, and the result is then `undefined`. */
export function parentPath(path: Path): Path | undefined {
  return path.length === 0 ? undefined : path.slice(0, -1);
}

/**
 * This function tells if `path` starts with each step of `prefix`. The empty path is a prefix of each path, and each path
 * is a prefix of itself. The function compares full steps, so `["doc"]` is not a prefix of `["docs"]`.
 */
export function isPrefixPath(prefix: Path, path: Path): boolean {
  return prefix.length <= path.length && prefix.every((step, at) => step === path[at]);
}

/** An index of a list as a step: digits with no zero at the start, as in RFC 6901. */
const INDEX = /^(?:0|[1-9][0-9]*)$/;

/** This function gives the value of one step of a value. It reads only the own properties of an object and the items of a list. */
function readStep(value: unknown, step: string): unknown {
  if (typeof value !== "object" || value === null) return undefined;
  if (Array.isArray(value) && !INDEX.test(step)) return undefined;
  return Object.hasOwn(value, step) ? (value as Readonly<Record<string, unknown>>)[step] : undefined;
}

/**
 * This function reads the value of a document at a path. The result is `undefined` when the document has no value there.
 * A read at the join of two paths is the same as two reads, one after the other.
 *
 * The function reads only own properties. Thus the step `constructor` or `__proto__` does not read a prototype.
 *
 * @example
 * ```ts
 * readPath({ users: [{ name: "Ada" }] }, ["users", "0", "name"]); // "Ada"
 * ```
 */
export function readPath(document: unknown, path: Path): unknown {
  return path.reduce(readStep, document);
}

const refuse = (error: string): ParsedPath => ({ tag: "err", error });

/** The parts of a form. The function `form` adds the checks that each form has. */
interface FormParts {
  readonly name: string;
  readonly holds: (step: string) => boolean;
  /** This function gives the text of the steps that `holds` accepted. */
  readonly write: (path: Path) => string;
  /** This function gives the steps of a text, or an error. It does not apply `holds`. */
  readonly read: (text: string) => ParsedPath;
}

/** This function makes a form. Both directions refuse a step that the form does not hold. */
function form({ name, holds, write, read }: FormParts): PathForm {
  return {
    name,
    holds,
    format: (path) => {
      const wrong = path.find((step) => !holds(step));
      if (wrong !== undefined) throw new RangeError(`${name}: the form has no text for the step ${JSON.stringify(wrong)}`);
      return write(path);
    },
    parse: (text) => {
      const parsed = read(text);
      if (parsed.tag === "err") return refuse(`${name}: ${parsed.error}`);
      const wrong = parsed.value.find((step) => !holds(step));
      return wrong === undefined ? parsed : refuse(`${name}: the step ${JSON.stringify(wrong)} is not permitted`);
    },
  };
}

/** A `~` that is not the start of `~0` or `~1`. */
const WRONG_TILDE = /~(?![01])/;

/**
 * A JSON Pointer (RFC 6901): `/users/0/name`. Each step has a `/` before it. In a step, `~0` is `~` and `~1` is `/`. The
 * empty path is the empty text. The form holds each step.
 */
export const JSON_POINTER: PathForm = form({
  name: "JSON Pointer",
  holds: () => true,
  write: (path) => path.map((step) => `/${step.replaceAll("~", "~0").replaceAll("/", "~1")}`).join(""),
  read: (text) => {
    if (text === "") return { tag: "ok", value: EMPTY_PATH };
    if (!text.startsWith("/")) return refuse("the text does not start with a slash");
    if (WRONG_TILDE.test(text)) return refuse("a ~ has no 0 or 1 after it");
    return { tag: "ok", value: text.slice(1).split("/").map((step) => step.replaceAll("~1", "/").replaceAll("~0", "~")) };
  },
});

/** This function gives the steps of a dot path, or `undefined` when a backslash has no dot and no backslash after it. */
function dotSteps(text: string): string[] | undefined {
  const steps: string[] = [];
  let step = "";
  // The start of the characters that are not in `step` yet.
  let start = 0;
  for (let at = 0; at < text.length; at += 1) {
    const char = text[at];
    if (char !== "\\" && char !== ".") continue;
    step += text.slice(start, at);
    start = at + 1;
    if (char === ".") {
      steps.push(step);
      step = "";
      continue;
    }
    // The next character is a part of the step. The loop goes past it.
    at += 1;
    if (text[at] !== "." && text[at] !== "\\") return undefined;
  }
  return [...steps, step + text.slice(start)];
}

/**
 * A dot path: `users.0.name`. In a step, `\.` is a dot and `\\` is a backslash. The empty path is the empty text. Thus the
 * form does not hold the empty step.
 */
export const DOT_PATH: PathForm = form({
  name: "dot path",
  holds: (step) => step !== "",
  write: (path) => path.map((step) => step.replace(/[.\\]/g, "\\$&")).join("."),
  read: (text) => {
    if (text === "") return { tag: "ok", value: EMPTY_PATH };
    const steps = dotSteps(text);
    return steps === undefined ? refuse("a backslash has no dot and no backslash after it") : { tag: "ok", value: steps };
  },
});

/** This function tells if a step is the name of an entry: it has text, and it is not `.` or `..`. */
const isName = (step: string): boolean => step !== "" && step !== "." && step !== "..";

/** This function gives the steps between the slashes of a text. */
const slashSteps = (text: string): Path => (text === "" ? EMPTY_PATH : text.split("/"));

/** The characters that end the path of a URL or that a URL parser changes. They are `?`, `#`, a backslash, a space and the control characters. */
const NOT_IN_URL_PATH = /[?#\\\u0000-\u0020\u007f]/;

/**
 * The path of a URL: `/docs/a%20b`. It starts with a slash, and the empty path is `/`. Each step has its percent escapes,
 * so a step can have a slash.
 *
 * - `format` gives the escapes of `encodeURIComponent`. `parse` also reads other escapes of the same step, for example `%2f`.
 * - The form does not hold an empty step, `.` or `..`, because a URL parser removes the last two, also as `%2E`.
 * - The form does not hold a step with half of a surrogate pair, because it has no UTF-8 bytes.
 * - `parse` refuses a slash at the end. `withoutEndSlash` of the entry `./url-path` removes it first.
 */
export const URL_PATH: PathForm = form({
  name: "URL path",
  holds: (step) => isName(step) && step.isWellFormed(),
  write: (path) => `/${path.map(encodeURIComponent).join("/")}`,
  read: (text) => {
    if (!text.startsWith("/")) return refuse("the text does not start with a slash");
    if (NOT_IN_URL_PATH.test(text)) return refuse("the text has a character that is not in the path of a URL");
    try {
      return { tag: "ok", value: slashSteps(text.slice(1)).map(decodeURIComponent) };
    } catch {
      return refuse("a percent escape is not correct");
    }
  },
});

/** This function tells if a step is a file name on a POSIX system. Such a name has no slash and no NUL, and it has UTF-8 bytes. */
const isFileName = (step: string): boolean => isName(step) && !/[/\0]/.test(step) && step.isWellFormed();

/**
 * A file path of a POSIX system, relative to a folder: `src/index.ts`. The empty path is `.`, the folder itself.
 *
 * The form does not hold an empty step, `.` or `..`. Thus no step goes to the folder above. The form also does not
 * hold a step with a slash, NUL or half of a surrogate pair.
 * `parse` refuses an absolute path and a slash at the end.
 */
export const POSIX_PATH: PathForm = form({
  name: "POSIX path",
  holds: isFileName,
  write: (path) => (path.length === 0 ? "." : path.join("/")),
  read: (text) => (text === "" ? refuse("the text is empty") : { tag: "ok", value: text === "." ? EMPTY_PATH : slashSteps(text) }),
});

/** An absolute file path of a POSIX system: `/etc/hosts`. The empty path is `/`. The form holds the same steps as `POSIX_PATH`. */
export const ABSOLUTE_POSIX_PATH: PathForm = form({
  name: "absolute POSIX path",
  holds: isFileName,
  write: (path) => `/${path.join("/")}`,
  read: (text) => (text.startsWith("/") ? { tag: "ok", value: slashSteps(text.slice(1)) } : refuse("the text does not start with a slash")),
});
