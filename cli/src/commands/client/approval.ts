import {
  createApprovalSchema,
  requestApprovalRevisionSchema,
  resolveApprovalSchema,
  resubmitApprovalSchema,
  type Approval,
  type ApprovalComment,
  type Issue,
} from "@rudderhq/shared";
import { Command } from "commander";
import {
  addClientAction,
  addClientResult,
  parseJsonObject,
  parseOptionalCsv,
  printClientRows,
  printOutput,
  readTextInputFile,
  type BaseClientOptions,
} from "./common.js";
import { describeCapability, formatExamplesAndCautions } from "./help.js";

interface ApprovalListOptions extends BaseClientOptions {
  orgId?: string;
  status?: string;
}

interface ApprovalDecisionOptions extends BaseClientOptions {
  decisionNote?: string;
  decidedByUserId?: string;
}

interface ApprovalCreateOptions extends BaseClientOptions {
  orgId?: string;
  type: string;
  requestedByAgentId?: string;
  payload: string;
  issueIds?: string;
}

interface ApprovalResubmitOptions extends BaseClientOptions {
  payload?: string;
}

interface ApprovalCommentOptions extends BaseClientOptions {
  bodyFile: string;
}

export function registerApprovalCommands(program: Command): void {
  const approval = program.command("approval").description("Approval operations");

  addClientAction(
    approval
      .command("list")
      .description("List approvals for an organization")
      .option("-O, --org-id <id>", "Organization ID")
      .option("--status <status>", "Status filter"),
    async (ctx, opts: ApprovalListOptions) => {
      const params = new URLSearchParams();
      if (opts.status) params.set("status", opts.status);
      const query = params.toString();
      const rows =
        (await ctx.api.get<Approval[]>(`/api/orgs/${ctx.orgId}/approvals${query ? `?${query}` : ""}`)) ?? [];

      printClientRows(rows, ctx.json, (row) => ({
        id: row.id,
        type: row.type,
        status: row.status,
        requestedByAgentId: row.requestedByAgentId,
        requestedByUserId: row.requestedByUserId,
      }));
    },
    { requireCompany: true },
  );

  addClientResult(
    describeCapability(approval.command("get"))
      .argument("<approvalId>", "Approval ID"),
    (ctx, approvalId: string) => ctx.api.get<Approval>(`/api/approvals/${approvalId}`),
  );

  addClientAction(
    describeCapability(approval.command("issues"))
      .argument("<approvalId>", "Approval ID"),
    async (ctx, approvalId: string) => {
      const rows = (await ctx.api.get<Issue[]>(`/api/approvals/${approvalId}/issues`)) ?? [];
      printOutput(rows, { json: ctx.json });
    },
  );

  addClientResult(
    describeCapability(approval.command("create"))
      .option("-O, --org-id <id>", "Organization ID")
      .requiredOption("--type <type>", "Approval type (hire_agent|approve_ceo_strategy)")
      .requiredOption("--payload <json>", "Approval payload as JSON object")
      .option("--requested-by-agent-id <id>", "Requesting agent ID")
      .option("--issue-ids <csv>", "Comma-separated linked issue IDs"),
    async (ctx, opts: ApprovalCreateOptions) => {
      const payloadJson = parseJsonObject(opts.payload, "payload");
      const payload = createApprovalSchema.parse({
        type: opts.type,
        payload: payloadJson,
        requestedByAgentId: opts.requestedByAgentId,
        issueIds: parseOptionalCsv(opts.issueIds),
      });
      return ctx.api.post<Approval>(`/api/orgs/${ctx.orgId}/approvals`, payload);
    },
    { requireCompany: true },
  );

  addClientResult(
    approval
      .command("approve")
      .description("Approve an approval request")
      .argument("<approvalId>", "Approval ID")
      .option("--decision-note <text>", "Decision note")
      .option("--decided-by-user-id <id>", "Decision actor user ID")
      .addHelpText("after", formatExamplesAndCautions({
        examples: [
          {
            description: "Read the approval payload before deciding:",
            command: "rudder approval get <approval-id> --json",
          },
          {
            description: "Record the durable approval decision with concise context:",
            command: "rudder approval approve <approval-id> --decision-note \"Approved after reviewing linked issues\" --json",
          },
        ],
        cautions: [
          "Read the approval and linked issues before approving; this is a governed mutation.",
          "approval approve/reject use --decision-note, while approval comment uses --body-file.",
        ],
      })),
    async (ctx, approvalId: string, opts: ApprovalDecisionOptions) => {
      const payload = resolveApprovalSchema.parse({
        decisionNote: opts.decisionNote,
        decidedByUserId: opts.decidedByUserId,
      });
      return ctx.api.post<Approval>(`/api/approvals/${approvalId}/approve`, payload);
    },
  );

  addClientResult(
    approval
      .command("reject")
      .description("Reject an approval request")
      .argument("<approvalId>", "Approval ID")
      .option("--decision-note <text>", "Decision note")
      .option("--decided-by-user-id <id>", "Decision actor user ID"),
    async (ctx, approvalId: string, opts: ApprovalDecisionOptions) => {
      const payload = resolveApprovalSchema.parse({
        decisionNote: opts.decisionNote,
        decidedByUserId: opts.decidedByUserId,
      });
      return ctx.api.post<Approval>(`/api/approvals/${approvalId}/reject`, payload);
    },
  );

  addClientResult(
    approval
      .command("request-revision")
      .description("Request revision for an approval")
      .argument("<approvalId>", "Approval ID")
      .option("--decision-note <text>", "Decision note")
      .option("--decided-by-user-id <id>", "Decision actor user ID"),
    async (ctx, approvalId: string, opts: ApprovalDecisionOptions) => {
      const payload = requestApprovalRevisionSchema.parse({
        decisionNote: opts.decisionNote,
        decidedByUserId: opts.decidedByUserId,
      });
      return ctx.api.post<Approval>(`/api/approvals/${approvalId}/request-revision`, payload);
    },
  );

  addClientResult(
    describeCapability(approval.command("resubmit"))
      .argument("<approvalId>", "Approval ID")
      .option("--payload <json>", "Payload JSON object"),
    async (ctx, approvalId: string, opts: ApprovalResubmitOptions) => {
      const payload = resubmitApprovalSchema.parse({
        payload: opts.payload ? parseJsonObject(opts.payload, "payload") : undefined,
      });
      return ctx.api.post<Approval>(`/api/approvals/${approvalId}/resubmit`, payload);
    },
  );

  addClientResult(
    describeCapability(approval.command("comment"))
      .argument("<approvalId>", "Approval ID")
      .option("--body-file <path>", "Read comment body from a file, or '-' for stdin")
      .addHelpText("after", formatExamplesAndCautions({
        examples: [
          {
            description: "Add a longer Markdown discussion note without deciding:",
            command: "rudder approval comment <approval-id> --body-file ./approval-note.md --json",
          },
          {
            description: "Ask a short follow-up from stdin:",
            command: "printf '%s\\n' 'Need one more linked issue checked.' | rudder approval comment <approval-id> --body-file -",
          },
        ],
        cautions: [
          "Comments do not approve or reject; use approve/reject/request-revision for the durable decision.",
          "Use --body-file for multiline Markdown. Do not pass decision notes here.",
        ],
      })),
    async (ctx, approvalId: string, opts: ApprovalCommentOptions) => {
      const body = await resolveBodyFile(opts.bodyFile);
      return ctx.api.post<ApprovalComment>(`/api/approvals/${approvalId}/comments`, {
        body,
      });
    },
  );
}

async function resolveBodyFile(inputPath: string | undefined): Promise<string> {
  if (!inputPath) {
    throw new Error("Provide --body-file <path>; use --body-file - for stdin");
  }
  return readTextInputFile(inputPath, "--body-file");
}
