import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { expandHome, findUp, isInside, nameKey, pathKey, pathKeys, resolvePath, samePath, toPosix } from "./paths.ts";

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

// The cases of portableLinkTarget in @procedures/archive (src/archive.test.ts)
describe("toPosix", () => {
  it("replaces the separator of Windows, and keeps a \\ of a name on the other systems", () => {
    expect(toPosix("..\\sub\\a.txt", "\\")).toBe("../sub/a.txt");
    expect(toPosix("../a\\b.txt", "/")).toBe("../a\\b.txt");
    expect(toPosix(["a", "b"].join(sep))).toBe("a/b");
  });
});

describe("the keys of a path", () => {
  it("gives one key for a path of Windows or macOS in each case and with each separator", () => {
    expect(pathKey("C:\\Git\\A.txt", "win32")).toBe("c:/git/a.txt");
    expect(pathKey("/Users/A", "darwin")).toBe("/users/a");
    expect(pathKey("/srv/A", "linux")).toBe("/srv/A");
    expect(pathKey("/srv/A")).toBe(pathKey("/srv/A", process.platform));
  });

  it("gives the name that Windows opens: lower case, with no dots and no spaces at the end", () => {
    for (const name of ["db", "DB", "Db", "db.", "db ", "DB. ", "db\t"]) expect(nameKey(name), JSON.stringify(name)).toBe("db");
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
