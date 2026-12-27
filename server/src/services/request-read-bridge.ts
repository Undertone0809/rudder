import type { Response } from "express";
import type { RustFoundationActor, RustFoundationBridge, RustFoundationResponse } from "./rust-foundation-bridge.js";
import { signedOrganizationRequest } from "./rust-organization-request.js";

export type RequestReadInput = (
  | { operation: "list"; status?: "open" | "resolved" | "cancelled" | "superseded"; kind?: "assistance" | "approval" }
  | { operation: "detail" | "block-audit-attempts"; requestId: string }
);

export const requestRequestRead = signedOrganizationRequest<RequestReadInput>({
  resource: "request-reads",
  action: "request.read",
  failureMessage: "Rust Request read request failed",
});

/** Selected GETs never fall back to Node projection or mutation ownership. */
export async function sendRequestRead(
  res: Response,
  bridge: RustFoundationBridge | undefined,
  actor: RustFoundationActor,
  orgId: string,
  input: RequestReadInput,
): Promise<void> {
  if (!bridge?.requestRead) {
    res.status(503).json({ error: "Rust Request reads are unavailable", code: "rust_foundation_request_read_unavailable" });
    return;
  }
  let response: RustFoundationResponse;
  try {
    response = await bridge.requestRead(actor, orgId, input);
  } catch {
    res.status(503).json({ error: "Rust Request reads are unavailable", code: "rust_foundation_request_read_request_failed" });
    return;
  }
  res.status(response.status).set("content-type", response.contentType).send(response.body);
}
