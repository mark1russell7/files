import { statSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { FILE_MODE_FORM, isFileMode, lsMode, statMode } from "./mode.ts";

// The cases of the copy in stack-setup of system-stack (src/openwrt.test.ts and src/forms.test.ts)
describe("lsMode", () => {
  it("gives the access bits of each class of users", () => {
    expect(lsMode("644")).toBe("-rw-r--r--");
    expect(lsMode("600")).toBe("-rw-------");
    expect(lsMode("640")).toBe("-rw-r-----");
    expect(lsMode("0755")).toBe("-rwxr-xr-x");
    expect(lsMode("777")).toBe("-rwxrwxrwx");
    expect(lsMode("000")).toBe("----------");
    expect(lsMode("0000")).toBe("----------");
    expect(lsMode("421")).toBe("-r---w---x");
  });

  it("gives a lower case s for set-user-ID and set-group-ID with the execute bit", () => {
    expect(lsMode("4755")).toBe("-rwsr-xr-x");
    expect(lsMode("2750")).toBe("-rwxr-s---");
    expect(lsMode("6711")).toBe("-rws--s--x");
  });

  it("gives an upper case S for set-user-ID and set-group-ID without the execute bit", () => {
    expect(lsMode("4644")).toBe("-rwSr--r--");
    expect(lsMode("2640")).toBe("-rw-r-S---");
    expect(lsMode("6000")).toBe("---S--S---");
  });

  it("gives a lower case t for the sticky bit with the execute bit, and an upper case T without it", () => {
    expect(lsMode("1777")).toBe("-rwxrwxrwt");
    expect(lsMode("1776")).toBe("-rwxrwxrwT");
    expect(lsMode("7644")).toBe("-rwSr-Sr-T");
    expect(lsMode("7777")).toBe("-rwsrwsrwt");
  });

  it("gives back the mode for each of the 4096 modes", () => {
    const bits = (text: string, mark: string): number => {
      const special = text[2] === mark || text[2] === mark.toUpperCase() ? 1 : 0;
      const execute = text[2] === "x" || text[2] === mark ? 1 : 0;
      return (special << 3) | ((text[0] === "r" ? 4 : 0) | (text[1] === "w" ? 2 : 0) | execute);
    };
    for (let value = 0; value <= 0o7777; value++) {
      const text = lsMode(value.toString(8).padStart(4, "0"));
      expect(text).toMatch(/^-([r-][w-][xsS-]){2}[r-][w-][xtT-]$/);
      const user = bits(text.slice(1, 4), "s");
      const group = bits(text.slice(4, 7), "s");
      const other = bits(text.slice(7, 10), "t");
      const special = ((user >> 3) << 2) | ((group >> 3) << 1) | (other >> 3);
      expect((special << 9) | ((user & 7) << 6) | ((group & 7) << 3) | (other & 7)).toBe(value);
    }
  });
});

describe("statMode", () => {
  it("gives the octal digits with no zero at the start", () => {
    expect(["644", "0644", "0600", "4755", "000", "0000", "0007", "1777"].map(statMode)).toEqual(["644", "644", "600", "4755", "0", "0", "7", "1777"]);
  });
});

describe("a mode of the system", () => {
  it("is also a number, and its bits of the kind of the file have no effect", () => {
    const { mode } = statSync(new URL("./mode.ts", import.meta.url));
    expect(mode).toBeGreaterThan(0o7777);
    expect(statMode(mode)).toBe((mode & 0o7777).toString(8));
    expect([0, 0o644, 0o100644, 0o104755].map(lsMode)).toEqual(["----------", "-rw-r--r--", "-rw-r--r--", "-rwsr-xr-x"]);
  });

  it("is the same after statMode, for each of the 4096 modes", () => {
    for (let value = 0; value <= 0o7777; value++) {
      const text = statMode(value);
      expect([isFileMode(text), statMode(text), lsMode(text)]).toEqual([true, text, lsMode(value)]);
    }
  });

  it.each([-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY])("is not the number %s", (mode) => {
    expect(() => lsMode(mode)).toThrow(RangeError);
    expect(() => statMode(mode)).toThrow(RangeError);
  });
});

describe("a text that is not a mode", () => {
  const bad = ["", "64444", "648", "rw-", " 644", "644 ", "0o644", "+644", "-644", "6.4"];

  it("is not a mode for isFileMode", () => {
    expect(bad.map(isFileMode)).toEqual(bad.map(() => false));
    expect(["644", "0644", "000", "7777", "64", "0"].every(isFileMode)).toBe(true);
    expect(FILE_MODE_FORM.test("0755")).toBe(true);
  });

  it("makes lsMode and statMode throw a RangeError", () => {
    for (const mode of bad) {
      expect(() => lsMode(mode)).toThrow(RangeError);
      expect(() => statMode(mode)).toThrow(RangeError);
    }
    expect(() => lsMode("648")).toThrow('The mode "648" is not 1 to 4 octal digits, for example "644".');
  });
});

