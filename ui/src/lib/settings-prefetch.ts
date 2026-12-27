import { chatsApi } from "@/api/chats";
import { schedulerHeartbeatsApi } from "@/api/heartbeats";
import { currentBoardAccessOptions } from "@/lib/query-options/access";
import { healthOptions } from "@/lib/query-options/health";
import {
  instanceBrowserSettingsOptions,
  instanceGeneralSettingsOptions,
  instanceNotificationSettingsOptions,
  instanceProductAnalyticsOptions,
  instanceProfileSettingsOptions,
  instanceShortcutSettingsOptions,
} from "@/lib/query-options/instanceSettings";
import { issueLabelsOptions } from "@/lib/query-options/issues";
import { organizationsListOptions } from "@/lib/query-options/orgs";
import { queryKeys } from "@/lib/queryKeys";
import type { QueryClient } from "@tanstack/react-query";

const SETTINGS_PREFETCH_STALE_TIME_MS = 60_000;
const SETTINGS_PREFETCH_DEDUPE_WINDOW_MS = 750;

type SettingsPrefetchTarget = {
  target: string;
  organizationId: string | null;
};

type ScheduledPrefetchHandle = () => void;

type IdleWindow = Window & {
  requestIdleCallback?: (
    callback: IdleRequestCallback,
    options?: IdleRequestOptions,
  ) => number;
  cancelIdleCallback?: (handle: number) => void;
};

const settingsPrefetchDedupe = new WeakMap<QueryClient, { key: string; startedAt: number }>();

function getPrefetchDedupeKey({ target, organizationId }: SettingsPrefetchTarget) {
  return `${target}::${organizationId ?? ""}`;
}

function shouldSkipRecentSettingsPrefetch(
  queryClient: QueryClient,
  target: SettingsPrefetchTarget,
) {
  const now = Date.now();
  const next = {
    key: getPrefetchDedupeKey(target),
    startedAt: now,
  };
  const previous = settingsPrefetchDedupe.get(queryClient);
  if (
    previous?.key === next.key
    && now - previous.startedAt < SETTINGS_PREFETCH_DEDUPE_WINDOW_MS
  ) {
    return true;
  }

  settingsPrefetchDedupe.set(queryClient, next);
  return false;
}

type SettingsPrefetchQuery = {
  queryKey: readonly unknown[];
  queryFn: () => Promise<unknown>;
  staleTime?: number;
};

function settingsPrefetchQueries(target: string, organizationId: string | null): SettingsPrefetchQuery[] {
  const timing = { staleTime: SETTINGS_PREFETCH_STALE_TIME_MS };
  const queries: SettingsPrefetchQuery[] = [
    currentBoardAccessOptions(timing),
    organizationsListOptions(timing),
  ];
  if (target.startsWith("/organization/settings")) {
    if (organizationId) {
      queries.push(
        {
          queryKey: queryKeys.chats.list(organizationId, "archived"),
          queryFn: () => chatsApi.list(organizationId, "archived"),
          ...timing,
        },
        issueLabelsOptions(organizationId, timing),
      );
    }
    return queries;
  }

  const routes = [
    ["/instance/settings/profile", instanceProfileSettingsOptions],
    ["/instance/settings/shortcuts", instanceShortcutSettingsOptions],
    ["/instance/settings/general", instanceGeneralSettingsOptions],
    ["/instance/settings/experimental", instanceGeneralSettingsOptions],
    ["/instance/settings/browser", instanceBrowserSettingsOptions],
    ["/instance/settings/notifications", instanceNotificationSettingsOptions],
    ["/instance/settings/privacy", instanceProductAnalyticsOptions],
    ["/instance/settings/about", healthOptions],
  ] as const;
  const route = routes.find(([prefix]) => target.startsWith(prefix));
  if (route) {
    queries.push(route[1](timing));
  } else if (target.startsWith("/instance/settings/heartbeats")) {
    queries.push({
      queryKey: queryKeys.instance.schedulerHeartbeats,
      queryFn: () => schedulerHeartbeatsApi.listInstanceSchedulerAgents(),
      staleTime: 15_000,
    });
  }
  return queries;
}

export function listSettingsPrefetchQueryKeys(target: string, organizationId: string | null): readonly unknown[][] {
  return settingsPrefetchQueries(target, organizationId).map(({ queryKey }) => [...queryKey]);
}

export function prefetchSettingsQueries(queryClient: QueryClient, { target, organizationId }: SettingsPrefetchTarget) {
  return Promise.allSettled(
    settingsPrefetchQueries(target, organizationId).map((options) => queryClient.prefetchQuery(options)),
  );
}

export function scheduleSettingsPrefetchQueries(
  queryClient: QueryClient,
  target: SettingsPrefetchTarget,
): ScheduledPrefetchHandle {
  if (shouldSkipRecentSettingsPrefetch(queryClient, target)) {
    return () => {};
  }

  const run = () => {
    void prefetchSettingsQueries(queryClient, target);
  };

  if (typeof window === "undefined") {
    const handle = globalThis.setTimeout(run, 0);
    return () => globalThis.clearTimeout(handle);
  }

  const idleWindow = window as IdleWindow;
  if (idleWindow.requestIdleCallback) {
    const handle = idleWindow.requestIdleCallback(run, { timeout: 500 });
    return () => idleWindow.cancelIdleCallback?.(handle);
  }

  const handle = window.setTimeout(run, 0);
  return () => window.clearTimeout(handle);
}

export { SETTINGS_PREFETCH_STALE_TIME_MS };
