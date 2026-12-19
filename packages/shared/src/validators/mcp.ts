import { z } from "zod";
import {
  MCP_AGENT_ACCESS_MODES,
  MCP_AGENT_BINDING_STATUSES,
  MCP_CONNECTION_ACCESS_MODES,
  MCP_CONNECTION_CANONICAL_STATES,
  MCP_CONNECTION_PROVIDERS,
  MCP_CONNECTION_SCOPES,
  MCP_CONNECTION_STATUSES,
  MCP_CONNECTION_TRANSPORTS,
  MCP_OAUTH_GRANT_STATUSES,
  MCP_PROVIDER_CATALOG,
  MCP_PROVIDER_CREDENTIAL_MODES,
  MCP_PROVIDER_ORGANIZATION_STATES,
  MCP_PROVIDER_SCOPE_MODES,
  MCP_TOOL_CAPABILITY_CLASSES,
} from "../constants.js";

const uuidSchema = z.string().uuid();
const timestampSchema = z.string().datetime({ offset: true });
const connectionNameSchema = z.string()
  .min(1)
  .max(80)
  .regex(/^[a-z0-9](?:[a-z0-9_-]*[a-z0-9])?$/, "Use lowercase letters, numbers, underscores, and hyphens");
const reservedMcpConnectionNames = new Set(["rudder-tools", "rudder-browser"]);
const environmentNameSchema = z.string()
  .min(1)
  .max(160)
  .regex(/^[A-Za-z_][A-Za-z0-9_]*$/, "Use a valid environment variable name");
const externalMcpToolNameSchema = z.string()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z0-9_.-]+$/, "Use an exact MCP tool name");
const externalMcpToolFilterSchema = z.array(externalMcpToolNameSchema).max(500);

export const mcpConnectionProviderSchema = z.enum(MCP_CONNECTION_PROVIDERS);
export const mcpConnectionScopeSchema = z.enum(MCP_CONNECTION_SCOPES);
export const mcpConnectionTransportSchema = z.enum(MCP_CONNECTION_TRANSPORTS);
export const mcpConnectionAccessModeSchema = z.enum(MCP_CONNECTION_ACCESS_MODES);
export const mcpAgentAccessModeSchema = z.enum(MCP_AGENT_ACCESS_MODES);
export const mcpConnectionCanonicalStateSchema = z.enum(MCP_CONNECTION_CANONICAL_STATES);
export const mcpProviderScopeModeSchema = z.enum(MCP_PROVIDER_SCOPE_MODES);
export const mcpProviderCredentialModeSchema = z.enum(MCP_PROVIDER_CREDENTIAL_MODES);
export const mcpProviderOrganizationStateSchema = z.enum(MCP_PROVIDER_ORGANIZATION_STATES);
export const mcpToolCapabilityClassSchema = z.enum(MCP_TOOL_CAPABILITY_CLASSES);
export const mcpProviderMaxAccessSchema = z.enum(["read_only", "read_write", "provider_granted"]);
export const mcpConnectionStatusSchema = z.enum(MCP_CONNECTION_STATUSES);
export const mcpOAuthGrantStatusSchema = z.enum(MCP_OAUTH_GRANT_STATUSES);
export const mcpAgentBindingStatusSchema = z.enum(MCP_AGENT_BINDING_STATUSES);

function addConfigIssue(ctx: z.RefinementCtx, path: string[], message: string) {
  ctx.addIssue({ code: z.ZodIssueCode.custom, path, message });
}

const stringMapSchema = z.record(z.string().max(8_192));
const environmentValueMapSchema = stringMapSchema.superRefine((values, ctx) => {
  for (const name of Object.keys(values)) {
    if (!environmentNameSchema.safeParse(name).success) {
      addConfigIssue(ctx, [name], `${name} must be a valid environment variable name`);
    }
  }
});
const safeHeaderSchema = stringMapSchema.superRefine((headers, ctx) => {
  const forbidden = new Set(["authorization", "cookie", "proxy-authorization", "x-api-key"]);
  for (const name of Object.keys(headers)) {
    if (forbidden.has(name.toLowerCase())) {
      addConfigIssue(ctx, [name], `${name} must be stored as encrypted credential material`);
    }
  }
});

export const mcpStdioSafeConfigSchema = z.object({
  command: z.string().min(1).max(2_048),
  args: z.array(z.string().max(8_192)).max(200).optional(),
  cwd: z.string().min(1).max(4_096).optional(),
  staticEnv: environmentValueMapSchema.optional(),
  forwardedEnv: z.array(environmentNameSchema).max(100).optional(),
  secretEnvNames: z.array(environmentNameSchema).max(100).optional(),
  toolAllowlist: externalMcpToolFilterSchema.optional(),
  toolDenylist: externalMcpToolFilterSchema.optional(),
}).strict().superRefine((value, ctx) => {
  const staticNames = new Set(Object.keys(value.staticEnv ?? {}));
  for (const name of value.secretEnvNames ?? []) {
    if (staticNames.has(name)) {
      addConfigIssue(ctx, ["staticEnv", name], `${name} is marked secret and cannot remain in safe config`);
    }
  }
});

export const mcpStreamableHttpSafeConfigSchema = z.object({
  url: z.string().url().max(8_192).optional(),
  staticHeaders: safeHeaderSchema.optional(),
  headersFromEnv: z.record(environmentNameSchema).optional(),
  bearerTokenEnvVar: environmentNameSchema.optional(),
  secretHeaderNames: z.array(z.string().min(1).max(256)).max(100).optional(),
  hasBearerToken: z.boolean().optional(),
  toolAllowlist: externalMcpToolFilterSchema.optional(),
  toolDenylist: externalMcpToolFilterSchema.optional(),
}).strict().superRefine((value, ctx) => {
  const staticNames = new Set(Object.keys(value.staticHeaders ?? {}).map((name) => name.toLowerCase()));
  const mappedNames = new Set(Object.keys(value.headersFromEnv ?? {}).map((name) => name.toLowerCase()));

  for (const name of value.secretHeaderNames ?? []) {
    if (staticNames.has(name.toLowerCase())) {
      addConfigIssue(ctx, ["staticHeaders", name], `${name} is marked secret and cannot remain in safe config`);
    }
  }
  for (const name of mappedNames) {
    if (staticNames.has(name)) {
      addConfigIssue(ctx, ["headersFromEnv", name],
        `${name} cannot have both a static value and an environment mapping`);
    }
  }
});

export const mcpConnectionSecretsMutationSchema = z.object({
  env: environmentValueMapSchema.optional(),
  headers: stringMapSchema.optional(),
  bearerToken: z.string().min(1).max(1_000_000).optional(),
}).strict().refine((value) => (
  Object.keys(value.env ?? {}).length > 0
  || Object.keys(value.headers ?? {}).length > 0
  || Boolean(value.bearerToken)
), {
  message: "At least one secret value is required",
});

export const mcpLegacyManualSafeConfigSchema = z.object({
  legacyConfigRetained: z.literal(true),
}).strict();

export const mcpCuratedSafeConfigSchema = z.object({
  featureGroups: z.object({
    mode: z.literal("provider_default"),
    excluded: z.array(z.string().min(1).max(120)).max(100),
  }).strict(),
}).strict();

export const mcpGitHubSafeConfigSchema = z.object({
  endpoint: z.literal("https://api.githubcopilot.com/mcp/"),
  scopeMode: z.literal("account"),
}).strict();

export const mcpGitHubPatSchema = z.string()
  .trim()
  .min(20)
  .max(255)
  .regex(/^(?:github_pat_|ghp_)[A-Za-z0-9_]+$/, "Use a GitHub fine-grained or legacy PAT");

export const mcpGitHubSecretsMutationSchema = z.object({
  bearerToken: mcpGitHubPatSchema,
}).strict();

export const mcpConnectionSafeConfigSchema = z.union([
  mcpStdioSafeConfigSchema,
  mcpStreamableHttpSafeConfigSchema,
  mcpLegacyManualSafeConfigSchema,
  mcpGitHubSafeConfigSchema,
  mcpCuratedSafeConfigSchema,
]);

const mcpConnectionInputFields = {
  name: connectionNameSchema,
  displayName: z.string().trim().min(1).max(120),
  provider: mcpConnectionProviderSchema,
  scope: mcpConnectionScopeSchema,
  ownerAgentId: uuidSchema.optional().nullable(),
  transport: mcpConnectionTransportSchema,
  externalScope: z.string().trim().min(1).max(512).optional().nullable(),
  accessMode: mcpConnectionAccessModeSchema.optional(),
  safeConfig: mcpConnectionSafeConfigSchema.default({}),
  startupTimeoutMs: z.number().int().min(100).max(300_000).default(10_000),
  toolTimeoutMs: z.number().int().min(100).max(900_000).default(60_000),
  enabled: z.boolean().default(true),
  required: z.boolean().default(false),
  secrets: mcpConnectionSecretsMutationSchema.optional(),
};

const providerAccessModes = {
  supabase: ["read_only", "read_write"],
  linear: ["read_only", "read_write"],
  notion: ["provider_default"],
  github: ["read_only", "read_write"],
  custom: ["provider_default", "read_only", "read_write"],
} as const;

function defaultAccessMode(provider: string | undefined) {
  if (provider === "supabase" || provider === "linear") return "read_write";
  if (provider === "github") return "read_only";
  return "provider_default";
}

function sameNames(left: string[], right: string[], caseInsensitive = false) {
  const normalize = (name: string) => caseInsensitive ? name.toLowerCase() : name;
  const leftNames = new Set(left.map(normalize));
  const rightNames = new Set(right.map(normalize));
  return leftNames.size === rightNames.size
    && [...leftNames].every((name) => rightNames.has(name));
}

type ConnectionConfig = {
  provider?: string;
  transport?: string;
  accessMode?: string;
  safeConfig?: unknown;
  enabled?: boolean;
  secrets?: z.infer<typeof mcpConnectionSecretsMutationSchema>;
};

function validateSafeConnectionConfig(
  value: ConnectionConfig,
  ctx: z.RefinementCtx,
  options: { allowManagedCuratedSafeConfig?: boolean } = {},
) {
  const accessMode = value.accessMode ?? defaultAccessMode(value.provider);
  const allowedAccessModes = value.provider
    ? providerAccessModes[value.provider as keyof typeof providerAccessModes]
    : undefined;
  if (!allowedAccessModes?.some((allowed) => allowed === accessMode)) {
    addConfigIssue(ctx, ["accessMode"], `${value.provider ?? "Unknown"} does not support ${accessMode}`);
  }

  if (value.provider === "github") {
    if (value.transport !== "streamable_http") {
      addConfigIssue(ctx, ["transport"], "GitHub MCP uses Rudder-managed Streamable HTTP");
    }
    if (!mcpGitHubSafeConfigSchema.safeParse(value.safeConfig).success) {
      addConfigIssue(ctx, ["safeConfig"], "GitHub connections require the managed GitHub account configuration");
    }
    return;
  }

  if (value.provider !== "custom") {
    if (value.transport !== "streamable_http") {
      addConfigIssue(ctx, ["transport"], "Curated providers use Rudder-managed Streamable HTTP");
    }
    const hasManagedCuratedConfig = (
      options.allowManagedCuratedSafeConfig === true
      && mcpCuratedSafeConfigSchema.safeParse(value.safeConfig).success
    );
    if (
      typeof value.safeConfig !== "object"
      || value.safeConfig === null
      || Array.isArray(value.safeConfig)
      || (Object.keys(value.safeConfig).length > 0 && !hasManagedCuratedConfig)
    ) {
      addConfigIssue(ctx, ["safeConfig"],
        "Curated provider URL, headers, and transport config are Rudder-managed");
    }
    if (value.secrets) {
      addConfigIssue(ctx, ["secrets"], "Curated provider credentials must come from its OAuth grant");
    }
    return;
  }

  if (value.transport === "stdio" && !mcpStdioSafeConfigSchema.safeParse(value.safeConfig).success) {
    addConfigIssue(ctx, ["safeConfig"], "STDIO connections require command-based safe config");
  }

  if (value.transport === "legacy_manual") {
    if (!mcpLegacyManualSafeConfigSchema.safeParse(value.safeConfig).success) {
      addConfigIssue(ctx, ["safeConfig"], "Legacy manual connections require compatibility config");
    }
    if (value.enabled !== false) {
      addConfigIssue(ctx, ["enabled"], "Legacy manual connections cannot be executable");
    }
  }

  if (value.transport !== "streamable_http") return;
  const parsed = mcpStreamableHttpSafeConfigSchema.safeParse(value.safeConfig);
  if (!parsed.success || !parsed.data.url) {
    addConfigIssue(ctx, ["safeConfig", "url"], "Custom Streamable HTTP connections require a URL");
  }
  if (!parsed.success) return;

  const config = parsed.data;
  const isAuthorization = (name: string) => name.toLowerCase() === "authorization";
  const sources = [
    Object.keys(config.headersFromEnv ?? {}).some(isAuthorization),
    config.secretHeaderNames?.some(isAuthorization) || Object.keys(value.secrets?.headers ?? {}).some(isAuthorization),
    Boolean(config.bearerTokenEnvVar),
    config.hasBearerToken === true || Boolean(value.secrets?.bearerToken),
  ];
  if (sources.filter(Boolean).length > 1) {
    addConfigIssue(ctx, ["safeConfig"], "Configure only one manual Authorization or Bearer source");
  }
}

function validateConnectionSecretMutation(value: ConnectionConfig, ctx: z.RefinementCtx) {
  if (value.provider === "github") {
    if (value.secrets && !mcpGitHubSecretsMutationSchema.safeParse(value.secrets).success) {
      addConfigIssue(ctx, ["secrets"], "GitHub connections accept only a fine-grained or legacy PAT");
    }
    return;
  }

  if (value.provider !== "custom") return;

  const { secrets, transport, safeConfig } = value;
  if (transport === "legacy_manual" && secrets) {
    addConfigIssue(ctx, ["secrets"], "Legacy manual connections cannot accept new secret values");
  }

  if (transport === "stdio") {
    const parsed = mcpStdioSafeConfigSchema.safeParse(safeConfig);
    if (!parsed.success) return;
    if (
      !sameNames(parsed.data.secretEnvNames ?? [], Object.keys(secrets?.env ?? {}))
      || Object.keys(secrets?.headers ?? {}).length > 0
      || secrets?.bearerToken
    ) {
      addConfigIssue(ctx, ["secrets"], "STDIO secret values must exactly match declared secret environment names");
    }
  }

  if (transport === "streamable_http") {
    const parsed = mcpStreamableHttpSafeConfigSchema.safeParse(safeConfig);
    if (!parsed.success) return;
    if (
      Object.keys(secrets?.env ?? {}).length > 0
      || !sameNames(parsed.data.secretHeaderNames ?? [], Object.keys(secrets?.headers ?? {}), true)
      || (parsed.data.hasBearerToken === true) !== Boolean(secrets?.bearerToken)
    ) {
      addConfigIssue(ctx, ["secrets"],
        "HTTP mutations accept only exactly declared encrypted headers and direct Bearer values");
    }
  }
}

// Curated providers have provider-specific setup semantics (OAuth or PAT,
// canonical target identity, and lifecycle activation). The generic create
// contract is intentionally limited to custom connections.
export const createMcpConnectionSchema = z.object({
  ...mcpConnectionInputFields,
  provider: z.literal("custom"),
})
  .strict()
  .superRefine((value, ctx) => {
    if (value.scope === "organization" && value.ownerAgentId) {
      addConfigIssue(ctx, ["ownerAgentId"], "Organization MCP connections cannot have an owner agent");
    }
    if (value.scope === "agent" && !value.ownerAgentId) {
      addConfigIssue(ctx, ["ownerAgentId"], "Agent MCP connections require an owner agent");
    }
  })
  .superRefine((value, ctx) => {
    if (reservedMcpConnectionNames.has(value.name)) {
      addConfigIssue(ctx, ["name"], `${value.name} is reserved for an internal Rudder runtime`);
    }
  })
  .superRefine(validateSafeConnectionConfig)
  .superRefine(validateConnectionSecretMutation)
  .transform((value) => ({
    ...value,
    accessMode: value.accessMode ?? defaultAccessMode(value.provider),
  }));

export const updateMcpConnectionSchema = z.object({
  displayName: mcpConnectionInputFields.displayName.optional(),
  externalScope: mcpConnectionInputFields.externalScope.optional(),
  accessMode: mcpConnectionAccessModeSchema.optional(),
  safeConfig: mcpConnectionSafeConfigSchema.optional(),
  startupTimeoutMs: z.number().int().min(100).max(300_000).optional(),
  toolTimeoutMs: z.number().int().min(100).max(900_000).optional(),
  enabled: z.boolean().optional(),
  required: z.boolean().optional(),
  secrets: mcpConnectionSecretsMutationSchema.optional(),
}).strict().refine((value) => Object.keys(value).length > 0, {
  message: "At least one connection field is required",
});

/**
 * Persisted-safe validation target after an immutable provider/transport
 * record has been merged with a public update payload. Existing encrypted
 * secret material is intentionally not required.
 */
const mcpConnectionMergedConfigFields = {
  provider: mcpConnectionProviderSchema,
  transport: mcpConnectionTransportSchema,
  accessMode: mcpConnectionAccessModeSchema,
  safeConfig: mcpConnectionSafeConfigSchema,
  enabled: z.boolean(),
};

export const mcpConnectionMergedConfigSchema = z.object(
  mcpConnectionMergedConfigFields,
).strict().superRefine((value, ctx) => {
  validateSafeConnectionConfig(value, ctx, { allowManagedCuratedSafeConfig: true });
});

/**
 * Mutation-aware validation target for create, secret rotation, or a safe
 * config change that alters secret declarations.
 */
export const mcpConnectionMutationConfigSchema = z.object({
  ...mcpConnectionMergedConfigFields,
  secrets: mcpConnectionSecretsMutationSchema.optional(),
}).strict()
  .superRefine((value, ctx) => {
    validateSafeConnectionConfig(value, ctx, { allowManagedCuratedSafeConfig: true });
  })
  .superRefine(validateConnectionSecretMutation);

export const mcpConnectionSummarySchema = z.object({
  id: uuidSchema,
  orgId: uuidSchema,
  scope: mcpConnectionScopeSchema,
  ownerAgentId: uuidSchema.nullable(),
  name: connectionNameSchema,
  displayName: z.string().min(1).max(120),
  provider: mcpConnectionProviderSchema,
  transport: mcpConnectionTransportSchema,
  externalScope: z.string().max(512).nullable(),
  accessMode: mcpConnectionAccessModeSchema,
  status: mcpConnectionStatusSchema,
  safeConfig: mcpConnectionSafeConfigSchema,
  startupTimeoutMs: z.number().int().positive(),
  toolTimeoutMs: z.number().int().positive(),
  enabled: z.boolean(),
  required: z.boolean(),
  hasCredentials: z.boolean(),
  lastDiscoveredAt: timestampSchema.nullable(),
  activatedAt: timestampSchema.nullable(),
  disabledAt: timestampSchema.nullable(),
  revokedAt: timestampSchema.nullable(),
  createdAt: timestampSchema,
  updatedAt: timestampSchema,
}).strict();

export const mcpProviderCatalogEntrySchema = z.object({
  id: mcpConnectionProviderSchema,
  label: z.string().min(1),
  curated: z.boolean(),
  requiresOAuth: z.boolean(),
  credentialMode: mcpProviderCredentialModeSchema,
  requiresScopeSelection: z.boolean(),
  scopeLabel: z.string().min(1),
  transports: z.array(mcpConnectionTransportSchema).min(1),
  accessModes: z.array(mcpConnectionAccessModeSchema).min(1),
  defaultAccessMode: mcpConnectionAccessModeSchema,
}).strict().superRefine((value, ctx) => {
  if (!value.accessModes.includes(value.defaultAccessMode)) {
    addConfigIssue(ctx, ["defaultAccessMode"], "Default access mode must be included in accessModes");
  }
});

export const mcpProviderCatalogSchema = z.array(mcpProviderCatalogEntrySchema);
mcpProviderCatalogSchema.parse(MCP_PROVIDER_CATALOG);

export const mcpOAuthStartSchema = z.object({}).strict();

export const mcpOAuthStartResponseSchema = z.object({
  connectionId: uuidSchema,
  authorizationUrl: z.string().url().max(16_384),
  expiresAt: timestampSchema,
}).strict();

export const mcpOAuthCallbackSchema = z.object({
  state: z.string().min(16).max(8_192),
  code: z.string().min(1).max(16_384).optional(),
  error: z.string().min(1).max(512).optional(),
  errorDescription: z.string().max(4_096).optional(),
  iss: z.string().url().max(8_192).optional(),
}).strict().superRefine((value, ctx) => {
  if (Boolean(value.code) === Boolean(value.error)) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: "OAuth callback must include exactly one of code or error",
    });
  }
});

export const mcpScopeSelectionSchema = z.object({
  connectionId: uuidSchema,
  externalScope: z.string().trim().min(1).max(512),
  accessMode: mcpConnectionAccessModeSchema,
}).strict();

export const mcpExternalScopeOptionSchema = z.object({
  id: z.string().min(1).max(512),
  displayName: z.string().min(1).max(240),
  metadata: z.record(z.unknown()).default({}),
}).strict();

export const mcpOAuthGrantSummarySchema = z.object({
  id: uuidSchema,
  connectionId: uuidSchema,
  providerSubject: z.string().max(1_024).nullable(),
  providerScopes: z.array(z.string().max(512)),
  externalScopeMetadata: z.record(z.unknown()),
  status: mcpOAuthGrantStatusSchema,
  hasCredentials: z.boolean(),
  expiresAt: timestampSchema.nullable(),
  lastRefreshedAt: timestampSchema.nullable(),
  revokedAt: timestampSchema.nullable(),
  createdAt: timestampSchema,
  updatedAt: timestampSchema,
}).strict();

export const mcpDiscoveredToolSchema = z.object({
  id: uuidSchema,
  connectionId: uuidSchema,
  externalToolName: z.string().min(1).max(240),
  rudderToolName: z.string().min(1).max(320),
  description: z.string().max(4_000).nullable(),
  inputSchema: z.record(z.unknown()),
  outputSchema: z.record(z.unknown()).nullable(),
  capabilityClass: mcpToolCapabilityClassSchema,
  policyRevision: z.number().int().positive(),
  catalogRevision: z.number().int().positive(),
  enabled: z.boolean(),
  removedAt: timestampSchema.nullable(),
}).strict();

export const mcpAgentBindingSchema = z.object({
  id: uuidSchema,
  connectionId: uuidSchema,
  agentId: uuidSchema,
  status: mcpAgentBindingStatusSchema,
  accessMode: mcpAgentAccessModeSchema,
  policyRevision: z.number().int().positive(),
  enabledToolIds: z.array(uuidSchema).max(500),
}).strict();

export const mcpAgentConnectionSummarySchema = z.object({
  connection: mcpConnectionSummarySchema,
  binding: mcpAgentBindingSchema.nullable(),
  tools: z.array(mcpDiscoveredToolSchema).max(500),
  reviewRequired: z.boolean(),
}).strict();

export const upsertMcpAgentBindingSchema = z.object({
  status: mcpAgentBindingStatusSchema.optional(),
  accessMode: mcpAgentAccessModeSchema.optional(),
  expectedRevision: z.number().int().positive().optional(),
  enabledToolIds: z.array(uuidSchema).max(500).optional(),
}).strict();

export const updateMcpAgentBindingSchema = upsertMcpAgentBindingSchema.refine((value) => Object.keys(value).length > 0, {
  message: "At least one binding field is required",
});

export const managedExternalMcpBindingSchema = z.object({
  bindingId: uuidSchema,
  serverName: connectionNameSchema,
  accessMode: mcpAgentAccessModeSchema,
  toolPolicy: z.object({
    mode: z.literal("allowlist"),
    allowedToolNames: z.array(z.string().min(1).max(320)).max(500),
  }).strict(),
  required: z.boolean(),
  startupTimeoutMs: z.number().int().positive(),
  toolTimeoutMs: z.number().int().positive(),
}).strict();

export const managedExternalMcpBindingsSchema = z.array(managedExternalMcpBindingSchema).max(100);

export const mcpProviderAvailabilitySchema = z.object({
  provider: z.enum(["supabase", "linear", "notion", "github"]),
  organization: z.object({
    state: mcpProviderOrganizationStateSchema,
    connectionId: uuidSchema.nullable(),
    maxAccess: mcpProviderMaxAccessSchema.nullable(),
    scopeMode: mcpProviderScopeModeSchema.nullable(),
    revision: z.number().int().positive().nullable(),
    affectedAgentCount: z.number().int().nonnegative().optional(),
    agentConnectionCount: z.number().int().nonnegative().optional(),
    historicalGrantConnectionIds: z.array(uuidSchema).max(100).optional(),
  }).strict(),
  agent: z.object({
    access: mcpAgentAccessModeSchema,
    activeRunUsesOlderPolicy: z.boolean(),
    connection: z.object({
      state: mcpProviderOrganizationStateSchema,
      connectionId: uuidSchema,
      maxAccess: mcpProviderMaxAccessSchema,
      revision: z.number().int().positive(),
    }).strict().nullable().default(null),
    effectiveSource: z.enum(["agent", "organization", "none"]).default("none"),
    effectiveConnectionId: uuidSchema.nullable().default(null),
    explicitlyDisabled: z.boolean().default(false),
  }).strict().optional(),
}).strict().superRefine((value, ctx) => {
  const { provider, organization, agent } = value;
  const { connectionId, maxAccess, scopeMode, revision } = organization;
  if (organization.state === "connected" && [connectionId, maxAccess, scopeMode, revision].includes(null)) {
    addConfigIssue(ctx, ["organization"], "Connected providers require a connection, access, scope, and revision");
  }

  if (maxAccess !== null) {
    const path = ["organization", "maxAccess"];
    if (provider === "notion" && maxAccess !== "provider_granted") {
      addConfigIssue(ctx, path, "Notion exposes provider-granted access");
    } else if (provider !== "notion" && maxAccess === "provider_granted") {
      addConfigIssue(ctx, path, `${provider} requires explicit read-only or read-write access`);
    }
  }

  const validScope = scopeMode === null
    || (provider === "supabase"
      ? scopeMode === "account" || scopeMode === "legacy_project"
      : scopeMode === (provider === "github" ? "account" : "workspace"));
  if (!validScope) {
    addConfigIssue(ctx, ["organization", "scopeMode"], `${provider} does not support ${scopeMode}`);
  }

  if (!agent || agent.access === "none") return;
  const validAgentAccess = provider === "notion"
    ? agent.access === "provider_granted"
    : agent.access === "read_only" || (agent.access === "read_write" && maxAccess === "read_write");
  if (!validAgentAccess) {
    addConfigIssue(ctx, ["agent", "access"], `${provider} agent access exceeds or conflicts with organization access`);
  }
});

export type CreateMcpConnection = z.infer<typeof createMcpConnectionSchema>;
export type UpdateMcpConnection = z.infer<typeof updateMcpConnectionSchema>;
export type McpOAuthStart = z.infer<typeof mcpOAuthStartSchema>;
export type McpOAuthCallback = z.infer<typeof mcpOAuthCallbackSchema>;
export type McpScopeSelection = z.infer<typeof mcpScopeSelectionSchema>;
export type UpsertMcpAgentBinding = z.infer<typeof upsertMcpAgentBindingSchema>;
export type UpdateMcpAgentBinding = z.infer<typeof updateMcpAgentBindingSchema>;
