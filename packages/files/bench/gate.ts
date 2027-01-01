/** The speed gate of the package as data. The script `speed-gate.ts` starts it, and a test starts it with planted times. */
import { fileURLToPath } from "node:url";
import type { SpeedGateCommand } from "@mark1russell7/rigor-bench/speed-gate";
import { CASES } from "./speed-cases.ts";

/** The names of the gate, its cases and the command of a child. The limit is the default of the shared harness: 1.5 times the base. */
export const SPEED_GATE: SpeedGateCommand = {
  gate: "files-speed",
  title: "The speed of the walks, of the globs, of the ignore rules, of the text cache and of the ZIP archives",
  cases: Object.keys(CASES),
  command: [process.execPath, fileURLToPath(new URL("speed-child.ts", import.meta.url))],
};
