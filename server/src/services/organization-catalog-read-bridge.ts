import type { Db } from "@rudderhq/db";
import { sql } from "drizzle-orm";
import type { Response } from "express";
import type { RustFoundationActor, RustFoundationBridge, RustFoundationResponse } from "./rust-foundation-bridge.js";
import { signedOrganizationRequest } from "./rust-organization-request.js";

export type OrganizationCatalogReadInput = {
  operation: "resources" | "intelligence-profiles";
  /** Signed Node connection context, never a caller-controlled query filter. */
  legacyDateTimezone?: string;
};

export const requestOrganizationCatalogRead = signedOrganizationRequest<OrganizationCatalogReadInput>({
  resource: "organization-catalog-reads",
  action: "organization_catalog.read",
  failureMessage: "Rust Organization catalog read request failed",
});

/** Selected GETs never fall back to Node projection or mutation ownership. */
export async function sendOrganizationCatalogRead(
  res: Response,
  bridge: RustFoundationBridge | undefined,
  actor: RustFoundationActor,
  orgId: string,
  input: OrganizationCatalogReadInput,
  db: Db,
): Promise<void> {
  if (!bridge?.organizationCatalogRead) {
    res.status(503).json({ error: "Rust Organization catalog reads are unavailable", code: "rust_foundation_organization_catalog_read_unavailable" });
    return;
  }
  let response: RustFoundationResponse;
  try {
    const [context] = await db.execute(sql<{ timezone: string }>`SELECT current_setting('TimeZone') AS timezone`);
    if (typeof context?.timezone !== "string") throw new Error("Missing database date context");
    response = await bridge.organizationCatalogRead(actor, orgId, { ...input, legacyDateTimezone: context.timezone });
  } catch {
    res.status(503).json({ error: "Rust Organization catalog reads are unavailable", code: "rust_foundation_organization_catalog_read_request_failed" });
    return;
  }
  res.status(response.status).set("content-type", response.contentType).send(response.body);
}
