import { useCallback, useEffect, useMemo, useState } from "react";

export type SidebarOrderStorage<T> = {
  event: string;
  key: (orgId: string, userId: string | null | undefined) => string;
  read: (key: string) => string[];
  write: (key: string, orderedIds: string[]) => void;
  sort: (items: T[], orderedIds: string[]) => T[];
  appendOrder: (items: T[]) => T[];
};

function areEqual(a: string[], b: string[]) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

export function useStoredSidebarOrder<T extends { id: string }>(
  items: T[],
  orgId: string | null | undefined,
  userId: string | null | undefined,
  storage: SidebarOrderStorage<T>,
) {
  const storageKey = useMemo(() => {
    if (!orgId) return null;
    return storage.key(orgId, userId);
  }, [orgId, userId, storage]);

  const [orderedIds, setOrderedIds] = useState<string[]>(() => {
    if (!storageKey) return items.map((item) => item.id);
    return storage.sort(items, storage.read(storageKey)).map((item) => item.id);
  });

  useEffect(() => {
    const nextIds = storageKey
      ? storage.sort(items, storage.read(storageKey)).map((item) => item.id)
      : items.map((item) => item.id);
    setOrderedIds((current) => (areEqual(current, nextIds) ? current : nextIds));
  }, [items, storageKey, storage]);

  useEffect(() => {
    if (!storageKey) return;
    const syncFromIds = (ids: string[]) => {
      const nextIds = storage.sort(items, ids).map((item) => item.id);
      setOrderedIds((current) => (areEqual(current, nextIds) ? current : nextIds));
    };
    const onStorage = (event: StorageEvent) => {
      if (event.key !== storageKey) return;
      syncFromIds(storage.read(storageKey));
    };
    const onCustomEvent = (event: Event) => {
      const detail = (event as CustomEvent<{ storageKey: string; orderedIds: string[] }>).detail;
      if (!detail || detail.storageKey !== storageKey) return;
      syncFromIds(detail.orderedIds);
    };

    window.addEventListener("storage", onStorage);
    window.addEventListener(storage.event, onCustomEvent);
    return () => {
      window.removeEventListener("storage", onStorage);
      window.removeEventListener(storage.event, onCustomEvent);
    };
  }, [items, storageKey, storage]);

  const orderedItems = useMemo(() => storage.sort(items, orderedIds), [items, orderedIds, storage]);

  const persistOrder = useCallback((ids: string[]) => {
    const idSet = new Set(items.map((item) => item.id));
    const filtered = ids.filter((id) => idSet.has(id));
    for (const item of storage.appendOrder(items)) {
      if (!filtered.includes(item.id)) filtered.push(item.id);
    }
    setOrderedIds((current) => (areEqual(current, filtered) ? current : filtered));
    if (storageKey) {
      storage.write(storageKey, filtered);
    }
  }, [items, storageKey, storage]);

  return { orderedItems, orderedIds, persistOrder };
}
