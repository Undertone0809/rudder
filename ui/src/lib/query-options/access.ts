import { accessApi } from "../../api/access";
import { queryKeys } from "../queryKeys";
import { staticQuery } from "./timing";

export const currentBoardAccessOptions = staticQuery(
  () => queryKeys.access.currentBoardAccess,
  () => accessApi.getCurrentBoardAccess(),
);
