/**
 * File modes: the octal mode of a file in the forms of `ls -l` and `stat -c %a`, with no file system access.
 *
 * A mode is a text of 3 or 4 octal digits, for example `644` or `4755`. The first digit of 4 digits holds the
 * special bits: set-user-ID (4), set-group-ID (2) and sticky (1). A mode of 3 digits has no special bits.
 *
 * The functions throw a `RangeError` for a text that is not a mode. Use `isFileMode` to examine a text first.
 */

/** The form of a mode: 3 or 4 octal digits. */
export const FILE_MODE_FORM: RegExp = /^[0-7]{3,4}$/;

/** This function tells if `mode` is a mode: 3 or 4 octal digits, for example `644` or `0755`. */
export function isFileMode(mode: string): boolean {
  return FILE_MODE_FORM.test(mode);
}

/** This function gives the value of `mode`. It throws a `RangeError` for a text that is not a mode. */
function modeValue(mode: string): number {
  if (!isFileMode(mode)) throw new RangeError(`The mode "${mode}" is not 3 or 4 octal digits, for example "644".`);
  return Number.parseInt(mode, 8);
}

/**
 * This function gives the three characters of `ls -l` for one class of users. The special bit goes in the place of `x`.
 * It is the lower case `mark` when the `x` bit is set. Else it is the upper case `mark`.
 */
function triple(bits: number, special: boolean, mark: string): string {
  const read = bits & 4 ? "r" : "-";
  const write = bits & 2 ? "w" : "-";
  const run = (bits & 1) !== 0;
  if (special) return read + write + (run ? mark : mark.toUpperCase());
  return read + write + (run ? "x" : "-");
}

/**
 * This function gives the mode of a regular file as `ls -l` writes it, for example `-rw-r--r--` for `644`.
 * The set-user-ID and set-group-ID bits give `s` or `S`, and the sticky bit gives `t` or `T`.
 * The lower case letter tells that the `x` bit is also set. Thus `4755` gives `-rwsr-xr-x`, and `1776` gives `-rwxrwxrwT`.
 *
 * @throws RangeError when `mode` is not 3 or 4 octal digits.
 */
export function lsMode(mode: string): string {
  const value = modeValue(mode);
  const user = triple((value >> 6) & 7, (value & 0o4000) !== 0, "s");
  const group = triple((value >> 3) & 7, (value & 0o2000) !== 0, "s");
  const other = triple(value & 7, (value & 0o1000) !== 0, "t");
  return `-${user}${group}${other}`;
}

/**
 * This function gives the mode as `stat -c %a` writes it: the octal digits with no zero at the start.
 * Thus `0644` gives `644`, `4755` gives `4755`, and `000` gives `0`.
 *
 * @throws RangeError when `mode` is not 3 or 4 octal digits.
 */
export function statMode(mode: string): string {
  return modeValue(mode).toString(8);
}
