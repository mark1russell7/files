/**
 * File modes: the octal mode of a file in the forms of `ls -l` and `stat -c %a`, with no file system access.
 *
 * A mode is a text of 1 to 4 octal digits, for example `644` or `4755`. The first digit of 4 digits holds the
 * special bits: set-user-ID (4), set-group-ID (2) and sticky (1). A shorter mode has zeros at its start, as in `chmod`. Thus the
 * result of `statMode` is also a mode.
 *
 * A mode is also a number, for example the `mode` of `fs.Stats` or of an entry of a tar list. The functions read its last 12 bits, and
 * they ignore the bits of the kind of the file.
 *
 * The functions throw a `RangeError` for a text that is not a mode. Use `isFileMode` to examine a text first.
 */

/** The form of a mode: 1 to 4 octal digits. */
export const FILE_MODE_FORM: RegExp = /^[0-7]{1,4}$/;

/** This function tells if `mode` is a mode: 1 to 4 octal digits, for example `644`, `0755` or `0`. */
export function isFileMode(mode: string): boolean {
  return FILE_MODE_FORM.test(mode);
}

/** The permission bits and the special bits of the mode of `fs.Stats`. The bits above them tell the kind of the file. */
const MODE_BITS = 0o7777;

/** This function gives the value of `mode`. It throws a `RangeError` for a value that is not a mode. */
function modeValue(mode: string | number): number {
  if (typeof mode === "number") {
    if (!Number.isInteger(mode) || mode < 0) throw new RangeError(`The mode ${mode} is not an integer of 0 or more.`);
    return mode & MODE_BITS;
  }
  if (!isFileMode(mode)) throw new RangeError(`The mode "${mode}" is not 1 to 4 octal digits, for example "644".`);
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
 * @throws RangeError when `mode` is a text that is not 1 to 4 octal digits. It is also the error of a number below 0 or with a fraction.
 */
export function lsMode(mode: string | number): string {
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
 * @throws RangeError when `mode` is a text that is not 1 to 4 octal digits. It is also the error of a number below 0 or with a fraction.
 */
export function statMode(mode: string | number): string {
  return modeValue(mode).toString(8);
}
