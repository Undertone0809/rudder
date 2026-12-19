import type {
  AgentIntegrationChatType,
  AgentIntegrationDropReason,
  AgentIntegrationOutboundStatus,
  AgentIntegrationProvider,
  AgentIntegrationProviderRegion,
  AgentIntegrationStatus,
  AgentIntegrationTransport,
} from "../constants.js";

export interface AgentIntegration {
  id: string;
  orgId: string;
  agentId: string;
  provider: AgentIntegrationProvider;
  status: AgentIntegrationStatus;
  transport: AgentIntegrationTransport;
  providerRegion: AgentIntegrationProviderRegion;
  appCredentialSecretId: string;
  externalAppId: string;
  externalBotOpenId: string | null;
  externalTenantKey: string | null;
  installerUserId: string | null;
  manageUrl: string | null;
  settings: AgentIntegrationSettings;
  installedAt: Date;
  revokedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface AgentIntegrationSettings {
  feishu?: FeishuIntegrationSettings;
}

export interface FeishuIntegrationSettings {
  dailySessionRolloverEnabled: boolean;
  dailySessionRolloverHours: number;
  dailySessionRolloverNotifyFeishu: boolean;
}

export type AgentIntegrationSummary = Omit<AgentIntegration, "appCredentialSecretId"> & {
  hasCredentialSecret: boolean;
};

interface RuntimeToolSummary {
  scope: "runtime";
  toolCount: number;
  tools: string[];
  authMode: "runtime_managed";
  cliFallbackAvailable: boolean;
}

export interface AgentRudderToolSummary extends RuntimeToolSummary {
  id: "rudder-tools";
  displayName: "Rudder MCP tools";
  kind: "rudder_mcp";
  status: "available";
  serverName: string;
  contract: "agent-v1";
}

export interface AgentBrowserToolSummary extends RuntimeToolSummary {
  id: "rudder-browser";
  displayName: "Rudder Browser";
  kind: "rudder_browser_mcp";
  status: "available" | "disabled";
  serverName: "rudder-browser";
  contract: "browser-v1";
}

interface SetupDetails {
  provider: AgentIntegrationProvider;
  providerRegion: AgentIntegrationProviderRegion;
  setupUrl: string;
  suggestedBotName: string;
  expiresAt: Date | null;
}

export interface AgentIntegrationSetupUrl extends SetupDetails {}

export type AgentIntegrationSetupSessionStatus =
  | "waiting_for_authorization"
  | "completed"
  | "failed"
  | "expired";

export interface AgentIntegrationSetupSession extends SetupDetails {
  id: string;
  status: AgentIntegrationSetupSessionStatus;
  statusDetail: string | null;
  integration: AgentIntegrationSummary | null;
}

interface IntegrationRecord {
  id: string;
  orgId: string;
  integrationId: string;
  createdAt: Date;
  updatedAt: Date;
}

export interface AgentIntegrationUserBinding extends IntegrationRecord {
  userId: string;
  externalOpenId: string;
  externalUnionId: string | null;
  boundAt: Date;
  revokedAt: Date | null;
}

export interface AgentIntegrationChatBinding extends IntegrationRecord {
  conversationId: string;
  externalChatId: string;
  externalChatType: AgentIntegrationChatType;
}

export interface AgentIntegrationInboundAudit {
  id: string;
  orgId: string | null;
  integrationId: string | null;
  provider: AgentIntegrationProvider;
  externalChatId: string | null;
  externalChatType: AgentIntegrationChatType | null;
  externalEventId: string | null;
  externalMessageId: string | null;
  senderOpenId: string | null;
  dropReason: AgentIntegrationDropReason;
  bodyPersisted: boolean;
  metadata: Record<string, unknown> | null;
  receivedAt: Date;
}

export interface AgentIntegrationOutboundMessage extends IntegrationRecord {
  conversationId: string | null;
  chatMessageId: string | null;
  issueId: string | null;
  runId: string | null;
  externalChatId: string;
  externalMessageId: string | null;
  status: AgentIntegrationOutboundStatus;
  lastPatchedAt: Date | null;
}

export interface AgentIntegrationBindingToken {
  id: string;
  orgId: string;
  integrationId: string;
  externalOpenId: string;
  externalUnionId: string | null;
  expiresAt: Date;
  consumedAt: Date | null;
  createdAt: Date;
}
