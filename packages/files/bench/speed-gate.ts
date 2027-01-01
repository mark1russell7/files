/**
 * The speed gate of the package: `node packages/files/bench/speed-gate.ts --base <commit> --dir <new folder>`, from the root of the
 * repository. In each case, the head takes at most 1.5 times the time of the base commit. This limit is the default of the shared harness.
 *
 * Each run also times a base that is 2 times slower, and the gate must read it as a block. Else the run is a no read, and a no read is not
 * a pass. Run the gate in CI only: a time from a shared computer tells nothing.
 */
import { speedGateCli } from "@mark1russell7/rigor-bench/speed-gate";
import { SPEED_GATE } from "./gate.ts";

process.exitCode = await speedGateCli(process.argv.slice(2), SPEED_GATE);
