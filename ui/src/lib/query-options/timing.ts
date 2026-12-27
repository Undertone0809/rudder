/** Scheduling options remain selected by the caller; these factories own only the resource request and cache key. */
export type ResourceQueryTiming = {
  enabled?: boolean;
  retry?: boolean | number;
  staleTime?: number;
  refetchInterval?: number | false;
  refetchIntervalInBackground?: boolean;
  refetchOnMount?: boolean | "always";
  refetchOnReconnect?: boolean | "always";
  refetchOnWindowFocus?: boolean | "always";
};

/** Each observer gets a fresh query function; the resource call stays deferred. */
export function staticQuery<K extends readonly unknown[], T>(key: () => K, load: () => T) {
  return (timing?: ResourceQueryTiming) => ({
    queryKey: key(),
    queryFn: () => load(),
    ...timing,
  });
}

export function idQuery<K extends readonly unknown[], T>(
  key: (id: string) => K,
  load: (id: string) => T,
) {
  return (id: string, timing?: ResourceQueryTiming, keyId = id) => ({
    queryKey: key(keyId),
    queryFn: () => load(id),
    ...timing,
  });
}

export function pairQuery<K extends readonly unknown[], T>(
  key: (first: string, second: string) => K,
  load: (first: string, second: string) => T,
) {
  return (
    first: string,
    second: string,
    timing?: ResourceQueryTiming,
    keyFirst = first,
    keySecond = second,
  ) => ({
    queryKey: key(keyFirst, keySecond),
    queryFn: () => load(first, second),
    ...timing,
  });
}
