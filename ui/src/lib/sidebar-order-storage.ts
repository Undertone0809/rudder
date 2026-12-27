function normalizeIdList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === "string" && item.length > 0);
}

export function sidebarOrderStorageKey(prefix: string, orgId: string, userId: string | null | undefined) {
  const user = userId?.trim() || "anonymous";
  return `${prefix}:${orgId}:${user}`;
}

export function readSidebarOrder(storageKey: string, getStorage: () => Storage): string[] {
  try {
    const raw = getStorage().getItem(storageKey);
    if (!raw) return [];
    return normalizeIdList(JSON.parse(raw));
  } catch {
    return [];
  }
}

export function writeSidebarOrder(
  storageKey: string,
  orderedIds: string[],
  getStorage: () => Storage,
  event: string,
) {
  const normalized = normalizeIdList(orderedIds);
  try {
    getStorage().setItem(storageKey, JSON.stringify(normalized));
  } catch {
    // Ignore storage write failures in restricted browser contexts.
  }
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent(event, {
      detail: { storageKey, orderedIds: normalized },
    }));
  }
}

/** Consume persisted IDs once, leaving each domain's default append policy to its caller. */
export function consumeStoredOrder<T extends { id: string }>(items: T[], orderedIds: string[]) {
  const remaining = new Map(items.map((item) => [item.id, item]));
  const sorted: T[] = [];
  for (const id of orderedIds) {
    const item = remaining.get(id);
    if (!item) continue;
    sorted.push(item);
    remaining.delete(id);
  }
  return { sorted, remaining };
}
