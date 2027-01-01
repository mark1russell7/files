// The test files of the mutation lane. A test file that the lane cannot start gets its name and its reason in `notRead` of mutation.json.
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["src/**/*.{test,spec}.{ts,tsx}"],
    // The clock of the lane (`timeoutMS` and `dryRunTimeoutMinutes`) stops a mutant. The added code of Stryker makes each test slower.
    testTimeout: 120_000,
    hookTimeout: 120_000,
  },
});
