import { seedOf } from "@mark1russell7/rigor-generators";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, posix, resolve, sep, win32 } from "node:path";
import fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { expandHome, findUp, isInside, nameKey, pathInside, pathKey, pathKeys, resolvePath, samePath, toPosix } from "./paths.ts";

const HOME = resolve("/home/user");

describe("expandHome", () => {
  it("replaces ~, ~/ and ~\\ with the home folder", () => {
    expect(expandHome("~", HOME)).toBe(HOME);
    expect(expandHome("~/a/b", HOME)).toBe(join(HOME, "a/b"));
    expect(expandHome("~\\a", HOME)).toBe(join(HOME, "a"));
  });

  it("does not change other paths", () => {
    for (const path of ["~user/a", "a/~/b", "/abs", "rel", "", "~~"]) expect(expandHome(path, HOME)).toBe(path);
  });
});

describe("resolvePath", () => {
  it("resolves against the base after expandHome", () => {
    const base = resolve("/work");
    expect(resolvePath("a", base, HOME)).toBe(join(base, "a"));
    expect(resolvePath("~/a", base, HOME)).toBe(join(HOME, "a"));
    expect(resolvePath(resolve("/x"), base, HOME)).toBe(resolve("/x"));
  });
});

// The cases of the copy in @procedures/fs (src/root.test.ts)
describe("isInside", () => {
  const root = resolve("/work/root");

  it("treats a name that starts with .. as a name, not as a parent", () => {
    expect(isInside(root, join(root, "..x"))).toBe(true);
    expect(isInside(root, join(root, "..", "x"))).toBe(false);
    expect(isInside(root, root)).toBe(true);
    expect(isInside(root, `${root}2`)).toBe(false);
    expect(isInside(root, join(root, "a", "b"))).toBe(true);
  });
});

// AL-227 of alerts: a check of linux paths on a Windows host used the rules of Windows. Each case runs here under the
// rules of the two systems, by the parameter, thus the result does not change with the system of the host.
type Case = readonly [folder: string, path: string, inside: boolean, same: boolean];
const CASES: Readonly<Record<"linux" | "win32", readonly Case[]>> = {
  linux: [
    ["/x/live-a", "/x/live-a/node_modules/pkg", true, false],
    ["/x/live-a", "/x/live-a", true, true],
    ["/x/live-a", "/x/live-a/", true, true],
    ["/x/live", "/x/live-a/node_modules", false, false],
    ["/x/live-a", "/x/live/node_modules", false, false],
    ["/x/live-a", "/x/live-a/..x", true, false],
    ["/x/live-a", "/x/live-a/../b", false, false],
    ["/srv/Live-a", "/srv/live-a", false, false],
    ["/x", "/", false, false],
  ],
  win32: [
    ["D:\\git\\live-a", "\\\\?\\d:\\GIT\\live-a\\node_modules\\pkg", true, false],
    ["D:\\git\\live-a", "D:\\git\\live\\node_modules\\pkg", false, false],
    ["C:\\Git\\Live-A\\", "\\\\?\\c:\\git\\live-a", true, true],
    ["D:\\git\\live-a", "D:/git/live-a/node_modules", true, false],
    ["D:\\git\\live-a", "E:\\git\\live-a", false, false],
    ["\\\\server\\share\\a", "\\\\?\\UNC\\server\\share\\a\\b", true, false],
    ["\\\\server\\share\\a", "\\\\?\\UNC\\Server\\Share\\A", true, true],
    ["D:\\git\\live-a", "D:\\git\\live-a\\..x", true, false],
  ],
};

describe("isInside and samePath under the rules of each system", () => {
  for (const platform of ["linux", "win32"] as const) {
    for (const [folder, path, inside, same] of CASES[platform]) {
      it(`${platform}: ${folder} and ${path}`, () => {
        expect(isInside(folder, path, platform)).toBe(inside);
        expect(samePath(folder, path, platform)).toBe(same);
        expect(samePath(path, folder, platform)).toBe(same);
      });
    }
  }

  it("uses the rules of the host when no platform is given", () => {
    const root = resolve("/work/root");
    expect(isInside(root, join(root, "a"))).toBe(isInside(root, join(root, "a"), process.platform));
    expect(samePath(root, `${root}${sep}`)).toBe(true);
  });
});

describe("the rule of macOS", () => {
  it("has no case of the letters in each function, and the result keeps the case of the path", () => {
    expect(samePath("/Users/A", "/users/a/", "darwin")).toBe(true);
    expect(isInside("/Users/A", "/users/a/B", "darwin")).toBe(true);
    expect(pathInside("/Users/A", "/users/a/Docs/../Work/B.txt", "darwin")).toBe("Work/B.txt");
    expect(pathInside("/", "/Users/A", "darwin")).toBe("Users/A");
    expect([pathInside("/Users/A", "/users/a", "darwin"), pathInside("/Users/A", "/users/ab", "darwin"), pathInside("/Users/A", "/Users", "darwin")]).toEqual(["", undefined, undefined]);
    // The lower case of this letter has two code units
    expect(pathInside("/İ", "/İ/İB/C", "darwin")).toBe("İB/C");
  });
});

describe("the long-path prefix", () => {
  it.each(["\\\\?\\", "//?/", "\\/?\\"])("is not significant in the form %s", (prefix) => {
    expect(isInside("C:\\a", `${prefix}c:/A/b`, "win32")).toBe(true);
    expect(samePath("C:\\a", `${prefix}c:/A/`, "win32")).toBe(true);
    expect(pathKey(`${prefix}C:/A/`, "win32")).toBe("c:/a");
    expect(pathKey(`${prefix}unc/Server/Share/a`, "win32")).toBe("//server/share/a");
    expect(pathInside(`${prefix}UNC\\server\\share`, "//Server/share/B", "win32")).toBe("B");
  });
});

describe("samePath and pathKey", () => {
  const name = fc.constantFrom("a", "A", "b\\c", "b", "c", "É", "é");
  const end = fc.constantFrom("", "/");

  it.each(["linux", "darwin", "win32"] as const)("give one answer for each two normal paths: %s", (platform) => {
    const root = platform === "win32" ? "C:/" : "/";
    const path = fc.tuple(fc.array(name, { minLength: 1, maxLength: 3 }), end).map(([names, slash]) => `${root}${names.join("/")}${slash}`);
    fc.assert(
      fc.property(path, path, (one, two) => {
        expect(samePath(one, two, platform)).toBe(pathKey(one, platform) === pathKey(two, platform));
        expect(samePath(one, two, platform)).toBe(isInside(one, two, platform) && isInside(two, one, platform));
      }),
      { numRuns: 500, seed: seedOf("samePath and pathKey") },
    );
  });

  it("keep two files of Linux and macOS with a backslash in a name", () => {
    expect(pathKey("/srv/a\\b", "linux")).toBe("/srv/a\\b");
    expect(pathKey("/srv/A\\b", "darwin")).toBe("/srv/a\\b");
  });
});

// The cases of portableLinkTarget in @procedures/archive (src/archive.test.ts)
describe("toPosix", () => {
  it("replaces the separator of Windows, and keeps a \\ of a name on the other systems", () => {
    expect(toPosix("..\\sub\\a.txt", "\\")).toBe("../sub/a.txt");
    expect(toPosix("../a\\b.txt", "/")).toBe("../a\\b.txt");
    expect(toPosix(["a", "b"].join(sep))).toBe("a/b");
  });
});

describe("pathInside", () => {
  it("gives the path below the folder with / on each system", () => {
    expect(pathInside("/work", "/work/a/b.ts", "linux")).toBe("a/b.ts");
    expect(pathInside("/work/", "/work/a/", "linux")).toBe("a");
    expect(pathInside("C:\\Work", "c:\\work\\Sub\\A.ts", "win32")).toBe("Sub/A.ts");
    expect(pathInside("C:/Work", "\\\\?\\C:\\Work\\a.ts", "win32")).toBe("a.ts");
    expect(pathInside(resolve("/work"), resolve("/work/a/b"))).toBe("a/b");
  });

  it("keeps a name that starts with two dots inside the folder", () => {
    for (const name of ["..x", "..x/a.json", "...", "..a/../..b"]) expect(pathInside("/work", `/work/${name}`, "linux"), name).toBe(posix.normalize(name));
    expect(pathInside("C:\\work", "C:\\work\\..x.json", "win32")).toBe("..x.json");
  });

  it("gives an empty text for the folder itself, and undefined for a path outside", () => {
    expect(pathInside("/work", "/work/", "linux")).toBe("");
    for (const path of ["/", "/work2", "/work/..", "/work/../x", "/other/work"]) expect(pathInside("/work", path, "linux"), path).toBeUndefined();
    for (const path of ["D:\\work\\a", "C:\\", "C:\\work2", "\\\\server\\share\\a"]) expect(pathInside("C:\\work", path, "win32"), path).toBeUndefined();
  });

  it("keeps a backslash in a name of Linux", () => {
    expect(pathInside("/work", "/work/a\\b", "linux")).toBe("a\\b");
  });

  it("gives back each path that a join makes, and agrees with isInside", () => {
    const name = fc.oneof(fc.constantFrom("..", ".", "..x", "...", "a", "B", "a b"), fc.stringMatching(/^[a-zA-Z0-9._ -]{1,4}$/));
    const platforms = fc.constantFrom<NodeJS.Platform>("linux", "win32");
    fc.assert(
      fc.property(fc.array(name, { maxLength: 4 }), fc.array(name, { maxLength: 5 }), platforms, (folders, names, platform) => {
        const rules = platform === "win32" ? win32 : posix;
        const folder = rules.join(platform === "win32" ? "C:\\" : "/", ...folders);
        const path = rules.join(folder, ...names);
        const inside = pathInside(folder, path, platform);
        expect(isInside(folder, path, platform)).toBe(inside !== undefined);
        if (inside !== undefined) expect(samePath(rules.join(folder, inside), path, platform)).toBe(true);
        if (!names.includes("..")) expect(inside).toBe(names.filter((one) => one !== ".").join("/"));
      }),
      { seed: seedOf("gives back each path that a join makes") },
    );
  });
});

describe("the keys of a path", () => {
  it("gives one key for the two forms of a folder that samePath finds equal", () => {
    const pairs: [NodeJS.Platform, string, string, string][] = [
      ["linux", "/srv/a/", "/srv/a", "/srv/a"],
      ["linux", "/", "/", "/"],
      ["win32", "C:\\Git\\", "c:/git", "c:/git"],
      ["win32", "C:\\", "c:/", "c:/"],
      ["win32", "\\\\?\\C:\\Git", "C:\\git\\", "c:/git"],
      ["win32", "\\\\?\\UNC\\server\\share\\a", "\\\\Server\\share\\a\\", "//server/share/a"],
    ];
    for (const [platform, left, right, key] of pairs) {
      expect(samePath(left, right, platform), left).toBe(true);
      expect([pathKey(left, platform), pathKey(right, platform)], left).toEqual([key, key]);
    }
    expect(pathKey("/Users/A/", "darwin")).toBe("/users/a");
    // On Linux, a name can have a colon
    expect(pathKey("a:/", "linux")).toBe("a:");
    expect(pathKey("", "linux")).toBe("");
  });

  it("gives one key for a path of Windows or macOS in each case and with each separator", () => {
    expect(pathKey("C:\\Git\\A.txt", "win32")).toBe("c:/git/a.txt");
    expect(pathKey("/Users/A", "darwin")).toBe("/users/a");
    expect(pathKey("/srv/A", "linux")).toBe("/srv/A");
    expect(pathKey("/srv/A")).toBe(pathKey("/srv/A", process.platform));
  });

  it("gives the name that Windows opens: lower case, with no dots and no spaces at the end", () => {
    for (const name of ["db", "DB", "Db", "db.", "db ", "DB. "]) expect(nameKey(name), JSON.stringify(name)).toBe("db");
    // Windows keeps each other white space
    expect(["db\t", "db\u00a0", "db\n"].map(nameKey)).toEqual(["db\t", "db\u00a0", "db\n"]);
    expect(nameKey("a.json")).toBe("a.json");
    expect(nameKey(".db")).toBe(".db");
    expect(nameKey("..")).toBe("");
  });

  it("gives the key of each segment, for each separator", () => {
    expect(pathKeys("Products/Ideas/I1")).toEqual(["products", "ideas", "i1"]);
    expect(pathKeys("\\products.\\ideas //i1/")).toEqual(["products", "ideas", "i1"]);
    expect(pathKeys("a/../b")).toEqual(["a", "", "b"]);
    expect(pathKeys("")).toEqual([]);
  });

  it("keeps a run of dots and spaces before a letter", () => {
    expect(nameKey(" . .A")).toBe(" . .a");
  });
});

describe("findUp", () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "files-up-"));
    mkdirSync(join(root, "a", "b", "c"), { recursive: true });
    writeFileSync(join(root, "a", "marker.json"), "{}");
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it("gives the nearest file of the name, at or above the start", () => {
    expect(findUp("marker.json", join(root, "a", "b", "c"))).toBe(join(root, "a", "marker.json"));
    expect(findUp("marker.json", join(root, "a"))).toBe(join(root, "a", "marker.json"));
  });

  it("gives null when no folder up to the root has the name", () => {
    expect(findUp(`missing-${Date.now()}-${process.pid}.json`, join(root, "a", "b"))).toBeNull();
  });
});
