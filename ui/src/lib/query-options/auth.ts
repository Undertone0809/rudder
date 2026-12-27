import { authApi } from "../../api/auth";
import { queryKeys } from "../queryKeys";
import { staticQuery } from "./timing";

export const authSessionOptions = staticQuery(() => queryKeys.auth.session, () => authApi.getSession());
