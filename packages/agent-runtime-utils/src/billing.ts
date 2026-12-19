function readEnv(env: NodeJS.ProcessEnv, key: string): string | null {
  const value = env[key];
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

export function inferOpenAiCompatibleBiller(
  env: NodeJS.ProcessEnv,
  fallback: string | null = "openai",
): string | null {
  const explicitOpenRouterKey = readEnv(env, "OPENROUTER_API_KEY");
  if (explicitOpenRouterKey) return "openrouter";

  const baseUrl =
    readEnv(env, "OPENAI_BASE_URL") ??
    readEnv(env, "OPENAI_API_BASE") ??
    readEnv(env, "OPENAI_API_BASE_URL");
  if (baseUrl && /openrouter\.ai/i.test(baseUrl)) return "openrouter";

  return fallback;
}

/** fetch with an abort-based timeout so a hanging provider api doesn't block the response indefinitely */
export async function fetchWithTimeout(url: string, init: RequestInit, ms = 8000): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

export function formatProviderError(source: string, error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return `${source}: ${message}`;
}

function stringifyError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

type ProbeSource<Token> = {
  name: string;
  onlyFlag: string;
  missingTokenError?: string;
  fetch: (token: Token | null, args: string[]) => Promise<Record<string, unknown>>;
};

export async function runQuotaProbe<Token>(options: {
  authField: "auth" | "authStatus";
  readAuth: () => Promise<unknown>;
  readToken: () => Promise<Token | null>;
  sources: [ProbeSource<Token>, ProbeSource<Token>];
  getQuotaWindows: () => Promise<unknown>;
}): Promise<void> {
  const args = process.argv.slice(2);
  const [first, second] = options.sources;
  const firstOnly = args.includes(first.onlyFlag);
  const secondOnly = args.includes(second.onlyFlag);
  if (firstOnly && secondOnly) {
    throw new Error(`Choose either ${first.onlyFlag} or ${second.onlyFlag}, not both.`);
  }

  const auth = await options.readAuth();
  const token = await options.readToken();
  const result: Record<string, unknown> = {
    timestamp: new Date().toISOString(),
    [options.authField]: auth,
    tokenAvailable: token != null,
  };
  for (const source of options.sources) {
    if ((source === first && secondOnly) || (source === second && firstOnly)) continue;
    if (!token && source.missingTokenError) {
      result[source.name] = { ok: false, error: source.missingTokenError, windows: [] };
      continue;
    }
    try {
      result[source.name] = { ok: true, ...await source.fetch(token, args) };
    } catch (error) {
      result[source.name] = { ok: false, error: stringifyError(error), windows: [] };
    }
  }

  if (!firstOnly && !secondOnly) {
    try {
      result.aggregated = await options.getQuotaWindows();
    } catch (error) {
      result.aggregated = { ok: false, error: stringifyError(error) };
    }
  }

  const sections = [first.name, second.name, "aggregated"];
  const ok = sections.some((section) => (result[section] as { ok?: boolean } | undefined)?.ok === true);
  if (args.includes("--json") || process.stdout.isTTY === false) {
    console.log(JSON.stringify({ ok, ...result }, null, 2));
  } else {
    console.log(`timestamp: ${result.timestamp}`);
    console.log(`auth: ${JSON.stringify(auth)}`);
    console.log(`tokenAvailable: ${token != null}`);
    for (const section of sections) {
      if (result[section]) console.log(`${section}: ${JSON.stringify(result[section], null, 2)}`);
    }
  }
  if (!ok) process.exitCode = 1;
}
