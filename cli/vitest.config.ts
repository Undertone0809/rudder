import { configDefaults, defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    exclude: [...configDefaults.exclude, "scripts/stage-native-packages.test.mjs"],
    testTimeout: 180000,
    hookTimeout: 180000,
  },
});
