import { agentsApi } from "../../api/agents";
import { queryKeys } from "../queryKeys";
import { idQuery } from "./timing";

export const agentsListOptions = idQuery(queryKeys.agents.list, organizationId => agentsApi.list(organizationId));
