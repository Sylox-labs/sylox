import { defineConfig } from "vitest/config";

// Some tests start programs or play through days of runs. The usual limit of 5 seconds is too short for that on a busy machine.
export default defineConfig({ test: { testTimeout: 20_000 } });
