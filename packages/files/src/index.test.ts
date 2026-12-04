import { describe, expect, it } from "vitest";
import * as entry from "./index.ts";

describe("the entry", () => {
  it("exports the functions of paths, globs, walks, modes and URL paths", () => {
    expect(Object.keys(entry).sort()).toEqual([
      "FILE_MODE_FORM", "SKIPPED_FOLDERS", "expandHome", "findEntries", "findEntriesAsync", "findFiles", "findFilesAsync", "findUp", "globBase", "globToRegExp", "isFileMode", "isGlob",
      "isInside", "isUnderBase", "joinUrlPath", "lsMode", "matchesGlob", "resolvePath", "samePath", "statMode", "toPosix", "walk", "withEndSlash", "withoutEndSlash",
    ]);
  });
});
