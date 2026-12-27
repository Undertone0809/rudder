import baseConfig from "./playwright.config";

export default {
  ...baseConfig,
  testMatch: "chat-response-annotations.spec.ts",
};
