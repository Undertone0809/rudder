import type { Project } from "@rudderhq/shared";
import {
  getProjectOrderStorageKey,
  PROJECT_ORDER_UPDATED_EVENT,
  readProjectOrder,
  sortProjectsByStoredOrder,
  writeProjectOrder,
} from "../lib/project-order";
import { useStoredSidebarOrder, type SidebarOrderStorage } from "./useStoredSidebarOrder";

type UseProjectOrderParams = {
  projects: Project[];
  orgId: string | null | undefined;
  userId: string | null | undefined;
};

const storage: SidebarOrderStorage<Project> = {
  event: PROJECT_ORDER_UPDATED_EVENT,
  key: getProjectOrderStorageKey,
  read: readProjectOrder,
  write: writeProjectOrder,
  sort: sortProjectsByStoredOrder,
  appendOrder: (items) => items,
};

export function useProjectOrder({ projects, orgId, userId }: UseProjectOrderParams) {
  const { orderedItems, orderedIds, persistOrder } = useStoredSidebarOrder(projects, orgId, userId, storage);
  return { orderedProjects: orderedItems, orderedIds, persistOrder };
}
