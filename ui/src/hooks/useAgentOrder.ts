import type { Agent } from "@rudderhq/shared";
import {
  AGENT_ORDER_UPDATED_EVENT,
  getAgentOrderStorageKey,
  readAgentOrder,
  sortAgentsByStoredOrder,
  writeAgentOrder,
} from "../lib/agent-order";
import { useStoredSidebarOrder, type SidebarOrderStorage } from "./useStoredSidebarOrder";

type UseAgentOrderParams = {
  agents: Agent[];
  orgId: string | null | undefined;
  userId: string | null | undefined;
};

const storage: SidebarOrderStorage<Agent> = {
  event: AGENT_ORDER_UPDATED_EVENT,
  key: getAgentOrderStorageKey,
  read: readAgentOrder,
  write: writeAgentOrder,
  sort: sortAgentsByStoredOrder,
  appendOrder: (items) => sortAgentsByStoredOrder(items, []),
};

export function useAgentOrder({ agents, orgId, userId }: UseAgentOrderParams) {
  const { orderedItems, orderedIds, persistOrder } = useStoredSidebarOrder(agents, orgId, userId, storage);
  return { orderedAgents: orderedItems, orderedIds, persistOrder };
}
