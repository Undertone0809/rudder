import { organizationRead, signedOrganizationRequest } from "./rust-organization-request.js";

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
export const sendRequestRead = organizationRead<RequestReadInput>(
  (bridge) => bridge.requestRead,
  "Rust Request reads are unavailable",
  "request",
).direct;
