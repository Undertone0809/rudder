import { projectsApi } from "../../api/projects";
import { queryKeys } from "../queryKeys";
import { idQuery } from "./timing";

export const projectsListOptions = idQuery(queryKeys.projects.list, organizationId => projectsApi.list(organizationId));
