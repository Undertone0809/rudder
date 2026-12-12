import { signedOrganizationRequest } from "./rust-organization-request.js";

export type CostReadOperation = "summary" | "by-agent" | "trend" | "by-agent-model"
  | "by-provider" | "by-biller" | "by-project" | "window-spend"
  | "finance-summary" | "finance-by-biller" | "finance-by-kind" | "finance-events";
export type CostReadInput = {
  operation: CostReadOperation;
  fromMs?: number;
  toMs?: number;
  granularity?: "hour" | "day";
  agentId?: string;
  projectId?: string;
  limit?: number;
};

/** Cost transport stays separate from bridge lifecycle and startup ownership. */
export const requestCostRead = signedOrganizationRequest<CostReadInput>({
  resource: "cost-reads",
  action: "cost.read",
  failureMessage: "Rust Cost read request failed",
});
