/** The check of a limit that a caller gives. */

/**
 * This function gives the limit `value`, or `standard` when the caller gives none.
 *
 * Each comparison with `NaN` is false. Thus a limit of `NaN`, for example from a setting that is not a number, would stop nothing.
 * @throws RangeError when the limit is not a number of 0 or more.
 */
export function limitOf(name: string, value: number | undefined, standard: number): number {
  const limit = value ?? standard;
  if (!(limit >= 0)) throw new RangeError(`The option ${name} is ${String(limit)}. Give a number of 0 or more.`);
  return limit;
}
