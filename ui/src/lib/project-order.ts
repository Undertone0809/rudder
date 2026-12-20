import type { Project } from "@rudderhq/shared";
import { consumeStoredOrder, readSidebarOrder, sidebarOrderStorageKey, writeSidebarOrder } from "./sidebar-order-storage";

export const PROJECT_ORDER_UPDATED_EVENT = "rudder:project-order-updated";
const PROJECT_ORDER_STORAGE_PREFIX = "rudder.projectOrder";
export function getProjectOrderStorageKey(orgId: string, userId: string | null | undefined): string {
  return sidebarOrderStorageKey(PROJECT_ORDER_STORAGE_PREFIX, orgId, userId);
}

export function readProjectOrder(storageKey: string): string[] {
  if (typeof window === "undefined") return [];
  return readSidebarOrder(storageKey, () => window.localStorage);
}

export function writeProjectOrder(storageKey: string, orderedIds: string[]) {
  writeSidebarOrder(storageKey, orderedIds, () => window.localStorage, PROJECT_ORDER_UPDATED_EVENT);
}

export function sortProjectsByStoredOrder(projects: Project[], orderedIds: string[]): Project[] {
  if (projects.length === 0) return [];
  if (orderedIds.length === 0) return projects;

  const { sorted, remaining: byId } = consumeStoredOrder(projects, orderedIds);
  for (const project of byId.values()) {
    sorted.push(project);
  }
  return sorted;
}
