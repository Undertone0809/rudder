import { issues, type Db } from "@rudderhq/db";
import { eq } from "drizzle-orm";
import { organizationDateContext } from "./organization-catalog-read-bridge.js";
import { organizationRead, signedOrganizationRequest } from "./rust-organization-request.js";

export type IssueMetadataReadInput = {
  operation: "attachments" | "work-products" | "follows";
  issueId?: string;
  /** Trusted adapter evidence that a Board userId was actually present. */
  boardUserContext?: boolean;
  /** Signed Node connection context, never a caller-controlled query filter. */
  legacyDateTimezone?: string;
};

export const requestIssueMetadataRead = signedOrganizationRequest<IssueMetadataReadInput>({
  resource: "issue-metadata-reads",
  action: "issue_metadata.read",
  failureMessage: "Rust Issue metadata read request failed",
});

/** Selected GETs never fall back to Node projection or mutation ownership. */
export const sendIssueMetadataRead = organizationRead<IssueMetadataReadInput>(
  (bridge) => bridge.issueMetadataRead,
  "Rust Issue metadata reads are unavailable",
  "issue_metadata",
).withTrailingDb(organizationDateContext);

/** Identity only: projection and linked-row organization checks belong to Rust. */
export async function issueMetadataReadIdentity(db: Db, issueId: string) {
  return db.select({ id: issues.id, orgId: issues.orgId }).from(issues)
    .where(eq(issues.id, issueId)).then((rows) => rows[0] ?? null);
}
