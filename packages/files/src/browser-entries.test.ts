import { readFileSync } from "node:fs";
import { isBuiltin } from "node:module";
import { isAbsolute, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { build, type BuildOptions, type Plugin } from "esbuild";
import { describe, expect, it } from "vitest";

// The folder of the package. The probe gives each file relative to it, with `/`.
const ROOT = fileURLToPath(new URL("..", import.meta.url));

// The entries that a browser can load. The README of the package makes this promise for each of them.
const BROWSER_ENTRIES = ["./url-path", "./glob", "./mode", "./ignore", "./path", "./structure"] as const;

const manifest = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { exports: Record<string, string> };

/** An import of a Node built-in: its specifier and the file that has the import. */
interface NodeImport {
  readonly specifier: string;
  readonly importer: string;
}

/** The module graph of an entry: each file that a bundle reads, and each import of a Node built-in. */
interface Graph {
  readonly files: readonly string[];
  readonly nodeImports: readonly NodeImport[];
}

/** This function tells if `specifier` names a Node built-in: a `node:` specifier, or a bare name, for example `fs` or `fs/promises`. */
function isNodeBuiltin(specifier: string): boolean {
  return specifier.startsWith("node:") || isBuiltin(specifier);
}

/**
 * This function gives the module graph of `options`. esbuild bundles it for a browser, so the graph has each file that
 * the entry imports, transitively. Each static import, each export from a module and each `import()` with a text is in it.
 * A type import is not in it, because a bundle does not load it.
 */
async function graphOf(options: Pick<BuildOptions, "entryPoints" | "stdin">): Promise<Graph> {
  const nodeImports: NodeImport[] = [];
  const probe: Plugin = {
    name: "node-imports",
    setup(bundle) {
      bundle.onResolve({ filter: /.*/ }, (args) => {
        if (!isNodeBuiltin(args.path)) return undefined;
        const importer = isAbsolute(args.importer) ? relative(ROOT, args.importer).replaceAll("\\", "/") : args.importer;
        nodeImports.push({ specifier: args.path, importer });
        return { path: args.path, external: true };
      });
    },
  };
  const result = await build({
    ...options,
    absWorkingDir: ROOT,
    bundle: true,
    write: false,
    metafile: true,
    platform: "browser",
    format: "esm",
    logLevel: "silent",
    plugins: [probe],
  });
  return { files: Object.keys(result.metafile.inputs).sort(), nodeImports };
}

/** This function gives the module graph of the export `entry` of the package. */
function graphOfEntry(entry: string): Promise<Graph> {
  const file = manifest.exports[entry];
  if (file === undefined) throw new Error(`The package has no export "${entry}".`);
  return graphOf({ entryPoints: [file] });
}

describe("the entries for a browser", () => {
  for (const entry of BROWSER_ENTRIES) {
    it(`${entry}: no file of its module graph imports a Node built-in`, async () => {
      const graph = await graphOfEntry(entry);
      expect(graph.files).toContain(manifest.exports[entry]!.replace(/^\.\//, ""));
      expect(graph.nodeImports).toEqual([]);
    });
  }
});

describe("the probe of the module graph", () => {
  it("finds the node: imports of each file that the entry imports, transitively", async () => {
    const graph = await graphOfEntry(".");
    expect(graph.files).toContain("src/paths.ts");
    expect(graph.files).toContain("src/walk.ts");
    expect(graph.nodeImports).toContainEqual({ specifier: "node:fs", importer: "src/paths.ts" });
    expect(graph.nodeImports).toContainEqual({ specifier: "node:fs/promises", importer: "src/walk.ts" });
    expect(graph.nodeImports.some(({ importer }) => importer === "src/index.ts")).toBe(false);
  });

  it("finds a bare built-in, a sub-path, an export from a module and an import()", async () => {
    const contents = [
      'import { readFileSync } from "fs";',
      'import { join } from "path/posix";',
      'export { cpus } from "node:os";',
      "export const read = readFileSync;",
      "export const joinPath = join;",
      'export const later = () => import("zlib");',
    ].join("\n");
    const graph = await graphOf({ stdin: { contents, loader: "ts", resolveDir: ROOT } });
    expect(graph.nodeImports.map(({ specifier }) => specifier).sort()).toEqual(["fs", "node:os", "path/posix", "zlib"]);
  });

  it("does not count a type import, because a bundle does not load it", async () => {
    const contents = 'import type { Stats } from "node:fs";\nexport type Entry = Stats;\nexport const one = 1;';
    const graph = await graphOf({ stdin: { contents, loader: "ts", resolveDir: ROOT } });
    expect(graph.nodeImports).toEqual([]);
  });

  it("does not count a package that has the name of a built-in after a scope", async () => {
    expect(isNodeBuiltin("fs")).toBe(true);
    expect(isNodeBuiltin("node:test")).toBe(true);
    expect(isNodeBuiltin("@scope/fs")).toBe(false);
    expect(isNodeBuiltin("./fs.ts")).toBe(false);
  });
});
