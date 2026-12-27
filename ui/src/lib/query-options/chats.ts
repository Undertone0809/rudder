import { chatsApi } from "../../api/chats";
import { queryKeys } from "../queryKeys";
import type { ResourceQueryTiming } from "./timing";

export function chatDetailOptions(
  organizationKey: string,
  conversationId: string,
  timing?: ResourceQueryTiming,
  keyConversationId = conversationId,
) {
  return {
    queryKey: queryKeys.chats.detail(organizationKey, keyConversationId),
    queryFn: () => chatsApi.get(conversationId),
    ...timing,
  };
}
