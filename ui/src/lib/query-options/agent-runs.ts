import { agentRunsApi } from "../../api/agent-runs";
import { queryKeys } from "../queryKeys";
import { idQuery } from "./timing";

export const organizationLiveRunsOptions = idQuery(
  queryKeys.liveRuns,
  organizationId => agentRunsApi.liveRunsForCompany(organizationId),
);

export const issueLiveRunsOptions = idQuery(
  queryKeys.issues.liveRuns,
  issueId => agentRunsApi.liveRunsForIssue(issueId),
);

export const issueActiveRunOptions = idQuery(
  queryKeys.issues.activeRun,
  issueId => agentRunsApi.activeRunForIssue(issueId),
);
