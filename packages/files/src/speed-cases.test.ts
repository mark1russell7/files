import { fileURLToPath } from "node:url";
import { canonicalJson, sha256Hex } from "@mark1russell7/rigor-generators";
import { afterAll, describe, expect, it } from "vitest";
import { CASES, PACKAGE_CASES, pathsOf, removeTrees, treeOf } from "../bench/speed-cases.ts";
import { findFiles } from "./walk.ts";

// The test uses only the folder of the package, because a mutation run copies only that folder.
const FOLDER = fileURLToPath(new URL("..", import.meta.url));

afterAll(removeTrees);

// This test reads no time. The speed gate reads the times in CI (`bench/speed-gate.ts`).
describe("the cases of the speed gate", { timeout: 60_000 }, () => {
  it.each(Object.keys(PACKAGE_CASES))("%s: gives one result for the same input, and it has work", async (id) => {
    const [first, second] = [await PACKAGE_CASES[id]?.(FOLDER), await PACKAGE_CASES[id]?.(FOLDER)];
    expect(first?.hash).toMatch(/^[0-9a-f]{64}$/);
    expect(second?.hash).toBe(first?.hash);
    const result = first?.run();
    // The results that are not empty: a count above zero, a list of the counts above zero, or a list of names
    if (Array.isArray(result)) expect(result).not.toContain(0);
    expect([0, "[]", "{}"]).not.toContain(typeof result === "number" ? result : canonicalJson(Array.isArray(result) ? result.map(String) : result));
    if (!id.startsWith("compile")) expect(sha256Hex(canonicalJson(first?.run()))).toBe(first?.hash);
    expect(Object.keys(CASES)).toContain(id);
  });

  it("have a tree in which each pattern of the walk finds and leaves out files", () => {
    const root = treeOf("files/speed/walk", 1000);
    const found = findFiles({ root, include: ["**"] }).length;
    expect(found).toBe(new Set(pathsOf("files/speed/walk", 1000)).size);
    for (const pattern of ["packages/**/*.ts", "docs/*.md", "**/core/**", "**/*.test.ts"]) {
      const some = findFiles({ root, include: [pattern] }).length;
      expect(some).toBeGreaterThan(0);
      expect(some).toBeLessThan(found);
    }
  });
});
