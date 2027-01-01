import { defineConfig } from "vitest/config";

/**
 * The time limit of a test and of a hook. Many tests write trees to the disk, and the disk of a shared runner can stop for some seconds.
 * In one red run, a test took 17 seconds, and its twin took 1.5 seconds. Thus a longer test is not a fault. A test that examines a time
 * has its own limit.
 */
const LIMIT_MS = 60_000;

export default defineConfig({
  test: {
    include: ["src/**/*.{test,spec}.{ts,tsx}"],
    testTimeout: LIMIT_MS,
    hookTimeout: LIMIT_MS,
  },
});
