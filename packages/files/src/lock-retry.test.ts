import { describe, expect, it } from "vitest";

import { budgetOf, retrySteps, type Budget, type RetrySystem, type SleepOp } from "./lock-retry.ts";
import { runSync } from "./steps.ts";

/** The retry with a clock that only its own waits move. So each wait has one exact value, and no test waits. */

const coded = (code: string): Error => Object.assign(new Error(code), { code });

interface Work {
  readonly op: "work";
}

/** This function does the work with the budget. It gives the waits, the number of tries and the last error. */
function run(budget: Budget, clock: { now: number }, answer: (tries: number) => unknown): { waits: number[]; tries: number; error: unknown } {
  const waits: number[] = [];
  let tries = 0;
  let error: unknown;
  try {
    runSync(retrySteps<Work, unknown>({ op: "work" }, budget), (request: Work | SleepOp) => {
      if (request.op === "work") return answer(++tries);
      waits.push(request.ms);
      clock.now += request.ms;
      return undefined;
    });
  } catch (thrown) {
    error = thrown;
  }
  return { waits, tries, error };
}

const systemOf = (clock: { now: number }, random: () => number, windows = false): RetrySystem => ({ now: () => clock.now, random, isWindows: () => windows });
const locked = (): never => {
  throw coded("EBUSY");
};

describe("the waits of a retry", () => {
  it("double from 10 ms to 100 ms, and end before the time of the budget", () => {
    const clock = { now: 5000 };
    const budget = budgetOf("retryMs", 400, undefined, systemOf(clock, () => 0.5));
    expect(run(budget, clock, locked)).toEqual({ waits: [10, 20, 40, 80, 100, 100], tries: 7, error: coded("EBUSY") });
    // The next step of the same call has only the time that stays
    expect(budget.left).toBe(50);
    expect(run(budget, clock, locked).waits).toEqual([10, 20]);
  });

  it.each([[0, [5, 10, 20]], [0.999, [15, 30, 60]]] as const)("have a random part from a half to one and a half: random %f", (random, waits) => {
    const clock = { now: 0 };
    expect(run(budgetOf("retryMs", 1000, undefined, systemOf(clock, () => random)), clock, locked).waits.slice(0, 3)).toEqual(waits);
  });

  it("take no time from the budget when the operation passes at its first try", () => {
    const clock = { now: 0 };
    const budget = budgetOf("retryMs", 100, undefined, systemOf(clock, () => 0.5));
    run(budget, clock, () => (clock.now += 80));
    expect(budget.left).toBe(100);
  });

  it("stop at an abort of the signal, and the operation does not start again", () => {
    const clock = { now: 0 };
    const stop = new AbortController();
    const budget = budgetOf("retryMs", 1000, stop.signal, systemOf(clock, () => 0.5));
    const result = run(budget, clock, (tries) => {
      if (tries === 2) stop.abort("stopped");
      return locked();
    });
    expect(result).toEqual({ waits: [10, 20], tries: 2, error: "stopped" });
  });
});

describe("the time of a budget", () => {
  it("is 2000 ms on Windows and 0 ms on the other platforms, or the time of the caller", () => {
    const clock = { now: 0 };
    const left = (windows: boolean, ms?: number): number => budgetOf("retryMs", ms, undefined, systemOf(clock, () => 0, windows)).left;
    expect([left(true), left(false), left(true, 0), left(false, 70)]).toEqual([2000, 0, 0, 70]);
  });

  it.each([Number.NaN, -1, "soon" as unknown as number])("refuses %s", (ms) => {
    expect(() => budgetOf("renameRetryMs", ms)).toThrow(/^The option renameRetryMs is .*\. Give a number of 0 or more\.$/);
  });
});
