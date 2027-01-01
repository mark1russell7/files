import { defineConfig } from "tsdown";

// The build for npm: ES modules in build/, with types. The workspace runs the source (main is src/index.ts).
// The package imports only node: modules, so the platform is node. The entries ./glob, ./ignore, ./mode, ./path, ./structure and ./url-path import no node: module, so a browser can load them.
export default defineConfig({
  entry: ["src/index.ts", "src/archive.ts", "src/atomic.ts", "src/glob.ts", "src/ignore.ts", "src/mode.ts", "src/path.ts", "src/structure.ts", "src/text-cache.ts", "src/url-path.ts"],
  outDir: "build",
  format: "esm",
  platform: "node",
  fixedExtension: false,
  sourcemap: true,
  dts: true,
  // One output file for each source file: with `sideEffects: false`, a bundler drops each file that a user does not import.
  unbundle: true,
  publint: true,
});
