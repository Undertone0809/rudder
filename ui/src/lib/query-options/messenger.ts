import { messengerApi } from "../../api/messenger";
import { queryKeys } from "../queryKeys";
import { idQuery, pairQuery } from "./timing";

export const messengerCustomGroupsOptions = idQuery(
  queryKeys.messenger.customGroups,
  organizationId => messengerApi.listCustomGroups(organizationId),
);

export const messengerSavedViewOptions = pairQuery(
  queryKeys.messenger.savedView,
  (organizationId, savedViewId) => messengerApi.getSavedView(organizationId, savedViewId),
);
