import { tmpdir } from "node:os";
import { join } from "node:path";
import { speedGateCli } from "@mark1russell7/rigor-bench/speed-gate";
import { describe, expect, it } from "vitest";
import { SPEED_GATE } from "../bench/gate.ts";

type Start = NonNullable<(typeof SPEED_GATE)["start"]>;

/**
 * This function starts the gate with planted times. No child starts, and no git starts. A case takes 10 ms in the base commit, with a small
 * noise. In the head, the case `slowCase` takes `times` times as long.
 */
async function gateWith(slowCase: string, times: number): Promise<{ readonly code: number; readonly out: string }> {
  const dir = join(tmpdir(), "files-speed-base-that-does-not-exist");
  let out = "";
  let count = 0;
  const start: Start = (argv, options) => {
    const end = (stdout: string): ReturnType<Start> => Promise.resolve({ code: 0, stdout, stderr: "" });
    const at = argv.indexOf("--case");
    if (at < 0) return end(argv.includes("rev-parse") ? `${"a".repeat(40)}\n` : "");
    const slow = argv.includes("--slow") ? Number(argv[argv.indexOf("--slow") + 1]) : 1;
    const inHead = options.cwd !== dir;
    const ms = 10 * (1 + (count++ % 5) / 1000) * slow * (inHead && argv[at + 1] === slowCase ? times : 1);
    return end(`${JSON.stringify({ ms, calls: 1, hash: "0".repeat(64) })}\n`);
  };
  const write = (text: string): void => void (out += text);
  const code = await speedGateCli(["--base", "main", "--dir", dir], { ...SPEED_GATE, start }, { stdout: write, stderr: write, env: {} });
  return { code, out };
}

// This test reads no time. It holds the wires of the gate: each case is in it, and a slower case fails the command.
describe("the speed gate with planted times", () => {
  it("passes when the head is as fast as the base", async () => {
    expect(await gateWith("", 1)).toMatchObject({ code: 0 });
  });

  it.each(SPEED_GATE.cases)("is red when one case is 2 times slower: %s", async (id) => {
    const { code, out } = await gateWith(id, 2);
    expect(out).toContain(`block: 1 of ${SPEED_GATE.cases.length} cases are beyond the claim. The first is "${id}".`);
    expect(code).toBe(1);
  });

  it("has a walk, a glob and an archive", () => {
    for (const name of [/^find the files/, /^match 5000 paths/, /^(read|write) a ZIP archive/]) expect(SPEED_GATE.cases.filter((id) => name.test(id))).not.toEqual([]);
  });
});
