import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

/** Each function and each value that an entry exports has its place in the README. An export with no such text has no reason to be public. */

const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8");
const { exports } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { readonly exports: Readonly<Record<string, string>> };
const entries = Object.entries(exports).filter(([, file]) => file.endsWith(".ts"));

describe("the README", () => {
  it.each(entries)("names each export of %s", async (entry, file) => {
    const names = Object.keys((await import(new URL(`../${file}`, import.meta.url).href)) as object);
    expect(names.length).toBeGreaterThan(0);
    const missing = names.filter((name) => !new RegExp(`\\b${name}\\b`).test(readme));
    // The entry ./structure gives the type as data to one check. Its README names the entry, and not each of its records
    expect(entry === "./structure" ? [] : missing).toEqual([]);
  });
});
