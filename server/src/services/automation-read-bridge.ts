import { organizationRead, signedOrganizationRequest } from "./rust-organization-request.js";

export type AutomationReadInput = {
  operation: "list" | "detail" | "runs";
  automationId?: string;
  limit?: number;
};

export const requestAutomationRead = signedOrganizationRequest<AutomationReadInput>({
  resource: "automation-reads",
  action: "automation.read",
  failureMessage: "Rust Automation read request failed",
});

/** Selected GETs never fall back to Node projection or mutation ownership. */
export const sendAutomationRead = organizationRead<AutomationReadInput>(
  (bridge) => bridge.automationRead,
  "Rust Automation reads are unavailable",
  "automation",
).direct;
