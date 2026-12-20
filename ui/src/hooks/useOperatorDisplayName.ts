import { resolveOperatorDisplayName } from "@/lib/operator-display";
import { instanceProfileSettingsOptions } from "@/lib/query-options/instanceSettings";
import { SETTINGS_PREFETCH_STALE_TIME_MS } from "@/lib/settings-prefetch";
import { useQuery } from "@tanstack/react-query";

export function useOperatorDisplayName(): string {
  const { data } = useQuery(instanceProfileSettingsOptions({ staleTime: SETTINGS_PREFETCH_STALE_TIME_MS }));

  return resolveOperatorDisplayName(data?.nickname);
}
