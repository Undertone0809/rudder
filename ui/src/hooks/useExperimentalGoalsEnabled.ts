import { healthOptions } from "@/lib/query-options/health";
import { useQuery } from "@tanstack/react-query";

export function useExperimentalGoalsEnabled() {
  const query = useQuery(healthOptions({ retry: false }));

  return {
    enabled: query.data?.features?.experimentalGoalsEnabled === true,
    isLoading: query.isLoading,
    error: query.error,
    retry: query.refetch,
  };
}
