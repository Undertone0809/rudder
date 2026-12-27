import { chatsApi } from "@/api/chats";
import { chatDetailOptions } from "@/lib/query-options/chats";
import { queryKeys } from "@/lib/queryKeys";
import type { QueryClient } from "@tanstack/react-query";

export function prefetchChatConversation(queryClient: QueryClient, orgId: string, chatId: string) {
  return Promise.all([
    queryClient.prefetchQuery(chatDetailOptions(orgId, chatId)),
    queryClient.prefetchQuery({
      queryKey: queryKeys.chats.messages(orgId, chatId),
      queryFn: () => chatsApi.listMessages(orgId, chatId, { includeTranscript: false }),
    }),
  ]);
}
