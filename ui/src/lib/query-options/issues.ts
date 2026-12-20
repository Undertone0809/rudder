import { issuesApi } from "../../api/issues";
import { queryKeys } from "../queryKeys";
import { idQuery } from "./timing";

export const issuesListOptions = idQuery(queryKeys.issues.list, organizationId => issuesApi.list(organizationId));

export const issueDetailOptions = idQuery(queryKeys.issues.detail, issueId => issuesApi.get(issueId));

export const issueLabelsOptions = idQuery(
  queryKeys.issues.labels,
  organizationId => issuesApi.listLabels(organizationId),
);
