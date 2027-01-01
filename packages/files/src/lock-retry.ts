/**
 * The retry of one operation while another program locks its file. The clock, the random number and the platform are inputs, so a
 * test has no real wait.
 */

import { codeOf } from "./fs-errors.ts";
import { limitOf } from "./limits.ts";
import { perform } from "./steps.ts";

/** On Windows, an antivirus or an indexer that holds the target open gives these errors for a short time. */
const LOCKED: ReadonlySet<string> = new Set(["EPERM", "EACCES", "EBUSY"]);

/** This function tells if the error is the error of a locked file. On a system other than Windows, it tells that the user has no permission. */
export const isLocked = (error: unknown): boolean => LOCKED.has(codeOf(error));

/** The default of `renameRetryMs` and of `retryMs` on Windows. A scan of a new file can lock it for a short time. */
export const WINDOWS_RENAME_RETRY_MS = 2000;

/** The parts of the system that decide the waits of a retry. */
export interface RetrySystem {
  /** This function gives the time in milliseconds of a clock that only goes forward. A change of the date does not change it. */
  readonly now: () => number;
  /** This function gives a number from 0 to 1. */
  readonly random: () => number;
  readonly isWindows: () => boolean;
}

/** The real system. Each function reads its source at each call, so a test can also change the source. */
export const REAL_SYSTEM: RetrySystem = {
  now: () => performance.now(),
  random: () => Math.random(),
  isWindows: () => process.platform === "win32",
};

/** The request of a wait. It ends early when the signal stops. */
export interface SleepOp {
  readonly op: "sleep";
  readonly ms: number;
  readonly signal: AbortSignal | undefined;
}

/** The time that the steps of one call have for their retries. Each step takes its part, so all the steps together have one limit. */
export interface Budget {
  left: number;
  readonly signal: AbortSignal | undefined;
  readonly system: RetrySystem;
}

/**
 * This function gives the time of one call: the option `name` of the caller, or the default of the platform.
 * @throws RangeError when the option is less than 0 or not a number.
 */
export function budgetOf(name: string, ms: number | undefined, signal?: AbortSignal, system: RetrySystem = REAL_SYSTEM): Budget {
  return { left: limitOf(name, ms, system.isWindows() ? WINDOWS_RENAME_RETRY_MS : 0), signal, system };
}

/**
 * These steps do one operation. While it is locked and the budget has time, they try it again with a longer wait each time. A random
 * part of each wait keeps two writers of one target out of step. After an abort of the signal, they do not start the operation.
 */
export function* retrySteps<Request, T>(request: Request, budget: Budget): Generator<Request | SleepOp, T, unknown> {
  const { now, random } = budget.system;
  const { signal } = budget;
  const deadline = now() + budget.left;
  let waited = false;
  try {
    for (let step = 10; ; step = Math.min(step * 2, 100)) {
      signal?.throwIfAborted();
      try {
        return yield* perform<Request, T>(request);
      } catch (error) {
        const delay = Math.round(step * (0.5 + random()));
        if (!isLocked(error) || now() + delay > deadline) throw error;
        waited = true;
        yield { op: "sleep", ms: delay, signal };
      }
    }
  } finally {
    // An operation with no wait takes no time from the budget, also when the disk is slow
    if (waited) budget.left = Math.max(0, deadline - now());
  }
}
