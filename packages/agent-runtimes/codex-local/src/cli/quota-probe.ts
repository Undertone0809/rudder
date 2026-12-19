#!/usr/bin/env node

import { runQuotaProbe } from "@rudderhq/agent-runtime-utils";
import {
  fetchCodexQuota,
  fetchCodexRpcQuota,
  getQuotaWindows,
  readCodexAuthInfo,
  readCodexToken,
} from "../server/quota.js";

await runQuotaProbe({
  authField: "auth",
  readAuth: readCodexAuthInfo,
  readToken: readCodexToken,
  getQuotaWindows,
  sources: [
    {
      name: "rpc",
      onlyFlag: "--rpc-only",
      fetch: async () => ({ ...await fetchCodexRpcQuota() }),
    },
    {
      name: "wham",
      onlyFlag: "--wham-only",
      missingTokenError: "No local Codex auth token found in ~/.codex/auth.json.",
      fetch: async (token) => ({ windows: await fetchCodexQuota(token!.token, token!.accountId) }),
    },
  ],
});
