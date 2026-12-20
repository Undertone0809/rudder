import { organizationSkillsApi } from "../../api/organizationSkills";
import { queryKeys } from "../queryKeys";
import { idQuery } from "./timing";

export const organizationSkillsOptions = idQuery(
  queryKeys.organizationSkills.list,
  organizationId => organizationSkillsApi.list(organizationId),
);
