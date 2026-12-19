import type { Response } from "express";
import type { RustFoundationActor, RustFoundationBridge, RustFoundationResponse } from "./rust-foundation-bridge.js";
import { signedOrganizationRequest } from "./rust-organization-request.js";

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
export async function sendAutomationRead(
  res: Response,
  bridge: RustFoundationBridge | undefined,
  actor: RustFoundationActor,
  orgId: string,
  input: AutomationReadInput,
): Promise<void> {
  if (!bridge?.automationRead) {
    res.status(503).json({ error: "Rust Automation reads are unavailable", code: "rust_foundation_automation_read_unavailable" });
    return;
  }
  let response: RustFoundationResponse;
  try {
    response = await bridge.automationRead(actor, orgId, input);
  } catch {
    res.status(503).json({ error: "Rust Automation reads are unavailable", code: "rust_foundation_automation_read_request_failed" });
    return;
  }
  res.status(response.status).set("content-type", response.contentType).send(response.body);
}
