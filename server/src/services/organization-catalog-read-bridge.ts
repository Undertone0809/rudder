import type { Db } from "@rudderhq/db";
import { sql } from "drizzle-orm";
import { organizationRead, signedOrganizationRequest } from "./rust-organization-request.js";

// Connection metadata only. All activity rows and public JSON stay native.
export function organizationDateContext(db: Db) {
  return db.execute(sql<{ timezone: string }>`SELECT current_setting('TimeZone') AS timezone`);
}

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
export const sendOrganizationCatalogRead = organizationRead<OrganizationCatalogReadInput>(
  (bridge) => bridge.organizationCatalogRead,
  "Rust Organization catalog reads are unavailable",
  "organization_catalog",
).withTrailingDb(organizationDateContext);
