import type { z } from "zod";
import type {
  McpAgentAccessMode,
  McpConnectionProvider,
  McpConnectionStatus,
  McpProviderOrganizationState,
  McpProviderScopeMode,
} from "../constants.js";
import type {
  managedExternalMcpBindingSchema,
  mcpAgentBindingSchema,
  mcpConnectionSummarySchema,
  mcpCuratedSafeConfigSchema,
  mcpDiscoveredToolSchema,
  mcpExternalScopeOptionSchema,
  mcpGitHubSafeConfigSchema,
  mcpOAuthGrantSummarySchema,
  mcpProviderCatalogEntrySchema,
} from "../validators/mcp.js";

export interface McpStdioSafeConfig {
  command: string;
  args?: string[];
  cwd?: string;
  staticEnv?: Record<string, string>;
  forwardedEnv?: string[];
  secretEnvNames?: string[];
  toolAllowlist?: string[];
  toolDenylist?: string[];
}

export interface McpStreamableHttpSafeConfig {
  url?: string;
  staticHeaders?: Record<string, string>;
  headersFromEnv?: Record<string, string>;
  bearerTokenEnvVar?: string;
  secretHeaderNames?: string[];
  hasBearerToken?: boolean;
  toolAllowlist?: string[];
  toolDenylist?: string[];
}

export interface McpConnectionSecretsMutation {
  env?: Record<string, string>;
  headers?: Record<string, string>;
  bearerToken?: string;
}

export interface McpLegacyManualSafeConfig {
  legacyConfigRetained: true;
}

export interface McpCuratedSafeConfig extends z.output<typeof mcpCuratedSafeConfigSchema> {}

export interface McpGitHubSafeConfig extends z.output<typeof mcpGitHubSafeConfigSchema> {}

export type McpConnectionSafeConfig =
  | McpStdioSafeConfig
  | McpStreamableHttpSafeConfig
  | McpLegacyManualSafeConfig
  | McpGitHubSafeConfig
  | McpCuratedSafeConfig;

// Server summaries use Dates for the timestamp fields serialized on the wire.
type ConnectionSummary = z.output<typeof mcpConnectionSummarySchema>;
export interface McpConnectionSummary extends Omit<
  ConnectionSummary,
  "safeConfig" | "lastDiscoveredAt" | "activatedAt" | "disabledAt" | "revokedAt" | "createdAt" | "updatedAt"
> {
  safeConfig: McpConnectionSafeConfig | Record<string, never>;
  lastDiscoveredAt: Date | null;
  activatedAt: Date | null;
  disabledAt: Date | null;
  revokedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface McpProviderCatalogEntry extends z.output<typeof mcpProviderCatalogEntrySchema> {}

export interface McpOAuthGrantSummary extends Omit<
  z.output<typeof mcpOAuthGrantSummarySchema>,
  "expiresAt" | "lastRefreshedAt" | "revokedAt" | "createdAt" | "updatedAt"
> {
  expiresAt: Date | null;
  lastRefreshedAt: Date | null;
  revokedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface McpOAuthStartResponse {
  connectionId: string;
  authorizationUrl: string;
  expiresAt: Date;
}

export interface McpOAuthCallbackResult {
  connectionId: string;
  status: Extract<McpConnectionStatus, "selecting_scope" | "active" | "needs_reauth" | "error">;
}

export interface McpExternalScopeOption extends z.output<typeof mcpExternalScopeOptionSchema> {}

export interface McpExternalScopeSelectionResponse {
  connection: McpConnectionSummary;
}

export interface McpDiscoveredTool extends Omit<z.output<typeof mcpDiscoveredToolSchema>, "removedAt"> {
  removedAt: Date | null;
}

export interface McpAgentBinding extends z.output<typeof mcpAgentBindingSchema> {
  /**
   * Compatibility-only exact tool filter. It may further restrict the
   * coarse access mode but must never grant a capability denied by it.
   */
  enabledToolIds: string[];
}

export interface McpAgentConnectionSummary {
  connection: McpConnectionSummary;
  binding: McpAgentBinding | null;
  tools: McpDiscoveredTool[];
  reviewRequired: boolean;
}

export interface McpProviderAvailability {
  provider: Exclude<McpConnectionProvider, "custom">;
  organization: {
    state: McpProviderOrganizationState;
    connectionId: string | null;
    maxAccess: Extract<McpAgentAccessMode, "read_only" | "read_write" | "provider_granted"> | null;
    scopeMode: McpProviderScopeMode | null;
    revision: number | null;
    affectedAgentCount?: number;
    /**
     * Superseded official connections whose encrypted OAuth grant is still
     * active. They remain disabled until an owner explicitly disconnects them.
     */
    historicalGrantConnectionIds?: string[];
    agentConnectionCount?: number;
  };
  agent?: {
    access: Exclude<McpAgentAccessMode, "full">;
    activeRunUsesOlderPolicy: boolean;
    connection: {
      state: McpProviderOrganizationState;
      connectionId: string;
      maxAccess: Extract<McpAgentAccessMode, "read_only" | "read_write" | "provider_granted">;
      revision: number;
    } | null;
    effectiveSource: "agent" | "organization" | "none";
    effectiveConnectionId: string | null;
    explicitlyDisabled: boolean;
  };
}

/**
 * Provider-neutral, run-scoped proxy descriptor consumed by runtime adapters.
 *
 * Provider scope, proxy coordinates, and credentials stay on the Rudder server.
 * Adapters receive only the binding identity, proxy server name, and explicit
 * allowlisted tool surface. Fixed proxy authentication is derived from run
 * context outside this array.
 */
export interface ManagedExternalMcpToolPolicy {
  mode: "allowlist";
  allowedToolNames: string[];
}

export interface ManagedExternalMcpBinding extends Omit<z.output<typeof managedExternalMcpBindingSchema>, "toolPolicy"> {
  toolPolicy: ManagedExternalMcpToolPolicy;
}

export type ManagedExternalMcpBindings = ManagedExternalMcpBinding[];
