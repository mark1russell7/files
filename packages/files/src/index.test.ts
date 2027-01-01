import { describe, expect, it } from "vitest";
import * as entry from "./index.ts";

describe("the entry", () => {
  it("exports the functions of paths, globs, ignore rules, walks, modes and URL paths", () => {
    expect(Object.keys(entry).sort()).toEqual([
      "FILE_MODE_FORM", "LEFT_OUT_REASONS", "SKIPPED_FOLDERS", "compileIgnore", "expandHome", "findEntries", "findEntriesAsync", "findFiles", "findFilesAsync", "findUp", "globBase", "globToRegExp", "isFileMode",
      "isGlob", "isIgnored", "isIgnoredPath", "isInside", "isUnderBase", "joinUrlPath", "lsMode", "matchesGlob", "nameKey", "pathInside", "pathKey", "pathKeys", "resolvePath", "samePath", "statMode", "toPosix", "walk", "withEndSlash", "withoutEndSlash",
    ]);
  });
});
