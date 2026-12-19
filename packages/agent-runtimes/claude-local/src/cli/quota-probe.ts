#!/usr/bin/env node

import { runQuotaProbe } from "@rudderhq/agent-runtime-utils";
import {
  captureClaudeCliUsageText,
  fetchClaudeCliQuota,
  fetchClaudeQuota,
  getQuotaWindows,
  parseClaudeCliUsageText,
  readClaudeAuthStatus,
  readClaudeToken,
} from "../server/quota.js";

await runQuotaProbe({
  authField: "authStatus",
  readAuth: readClaudeAuthStatus,
  readToken: readClaudeToken,
  getQuotaWindows,
  sources: [
    {
      name: "oauth",
      onlyFlag: "--oauth-only",
      missingTokenError: "No Claude OAuth access token found in local credentials files.",
      fetch: async (token) => ({ windows: await fetchClaudeQuota(token!) }),
    },
    {
      name: "cli",
      onlyFlag: "--cli-only",
      fetch: async (_token, args) => {
        const rawCliText = args.includes("--raw-cli") ? await captureClaudeCliUsageText() : null;
        const windows = rawCliText ? parseClaudeCliUsageText(rawCliText) : await fetchClaudeCliQuota();
        return { windows, ...(rawCliText ? { rawText: rawCliText } : {}) };
      },
    },
  ],
});
