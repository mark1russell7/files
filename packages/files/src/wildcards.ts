/**
 * The part that the globs and the ignore rules share: the source of a regular expression for wildcards. The time of a match is in
 * proportion to the length of the path.
 *
 * A plain translation for example `[^/]*a[^/]*b` tries each place of `a` again when `b` does not match. Each more star then multiplies
 * the time by the length of the name. But the text between two stars has a fixed length, and the next star takes the rest. Thus the
 * nearest place of a text is always as good as a later place. So the expression takes that place and does not go back.
 *
 * A lookahead keeps no other choices after its match. So `(?=(?<n0>…))\k<n0>` matches the nearest place one time. The groups have
 * names, because a number changes when the expression becomes a part of a longer one.
 */

/** The limit of the wildcards of one expression. The engine refuses an expression with some thousands more. */
const MAX_WILDCARDS = 4096;

/** The names of the groups of one expression. */
export class GroupNames {
  #next = 0;

  /**
   * This function gives a name that the expression does not have yet.
   * @throws RangeError when the expression has more than `MAX_WILDCARDS` names.
   */
  next(): string {
    if (this.#next >= MAX_WILDCARDS) throw new RangeError(`A pattern gives an expression with more than ${MAX_WILDCARDS} wildcards.`);
    return `n${this.#next++}`;
  }
}

/** This function gives the source of zero or more of `repeat` and then the nearest `text`. The match does not go back to a later place. */
export function nearest(names: GroupNames, repeat: string, text: string): string {
  const name = names.next();
  return `(?=(?<${name}>${repeat}*?${text}))\\k<${name}>`;
}

/**
 * This function gives the source of `texts` with zero or more of `repeat` between each two of them. Each text that is not the first or
 * the last must have a fixed length. The caller must put the end of the subject, or a text that `repeat` cannot match, after the source.
 */
export function starred(names: GroupNames, repeat: string, texts: readonly string[]): string {
  const [first = "", ...rest] = texts;
  return first + rest.map((text, index) => (index === rest.length - 1 ? `${repeat}*${text}` : nearest(names, repeat, text))).join("");
}
