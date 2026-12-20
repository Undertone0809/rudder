import { healthApi } from "../../api/health";
import { queryKeys } from "../queryKeys";
import { staticQuery } from "./timing";

export const healthOptions = staticQuery(() => queryKeys.health, () => healthApi.get());
