import type { Agent } from "@rudderhq/shared";
import { consumeStoredOrder, readSidebarOrder, sidebarOrderStorageKey, writeSidebarOrder } from "./sidebar-order-storage";

export const AGENT_ORDER_UPDATED_EVENT = "rudder:agent-order-updated";
const AGENT_ORDER_STORAGE_PREFIX = "rudder.agentOrder";
export function getAgentOrderStorageKey(orgId: string, userId: string | null | undefined): string {
  return sidebarOrderStorageKey(AGENT_ORDER_STORAGE_PREFIX, orgId, userId);
}

export function readAgentOrder(storageKey: string): string[] {
  return readSidebarOrder(storageKey, () => localStorage);
}

export function writeAgentOrder(storageKey: string, orderedIds: string[]) {
  writeSidebarOrder(storageKey, orderedIds, () => localStorage, AGENT_ORDER_UPDATED_EVENT);
}

export function sortAgentsByDefaultSidebarOrder(agents: Agent[]): Agent[] {
  return [...agents].sort((left, right) => left.name.localeCompare(right.name));
}

export function sortAgentsByStoredOrder(agents: Agent[], orderedIds: string[]): Agent[] {
  if (agents.length === 0) return [];

  const defaultSorted = sortAgentsByDefaultSidebarOrder(agents);
  if (orderedIds.length === 0) return defaultSorted;

  const { sorted, remaining: byId } = consumeStoredOrder(defaultSorted, orderedIds);
  for (const agent of defaultSorted) {
    if (byId.has(agent.id)) {
      sorted.push(agent);
      byId.delete(agent.id);
    }
  }

  return sorted;
}
