import { defineConfig } from "vitest/config";

// Runs only under `firebase emulators:exec` (see the test:emulator script).
export default defineConfig({
  test: {
    include: ["test/emulator/**/*.test.ts"],
    environment: "node",
    testTimeout: 20000,
    fileParallelism: false,
  },
});
