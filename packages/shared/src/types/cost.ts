import type { AgentRole, BillingType } from "../constants.js";
import type { CachedInputTokenSemantics } from "../token-usage.js";

interface TokenUsage {
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  cachedInputTokenSemantics?: CachedInputTokenSemantics;
}

interface CostUsage extends TokenUsage {
  costCents: number;
}

interface ProviderModel {
  provider: string;
  biller: string;
  billingType: BillingType;
  model: string;
}

export interface CostEvent extends CostUsage, ProviderModel {
  id: string;
  orgId: string;
  agentId: string;
  issueId: string | null;
  projectId: string | null;
  goalId: string | null;
  heartbeatRunId: string | null;
  idempotencyKey?: string | null;
  budgetEvaluatedAt?: Date | null;
  billingCode: string | null;
  occurredAt: Date;
  createdAt: Date;
}

export interface CostSummary extends TokenUsage {
  orgId: string;
  spendCents: number;
  budgetCents: number;
  utilizationPercent: number;
  totalTokens: number;
  eventCount: number;
  tokenEventCount: number;
  /** Cumulative agent-runtime time overlapping the selected range. */
  activeDurationMs: number;
}

export type CostTrendGranularity = "hour" | "day";

export interface CostTrendPoint extends CostUsage {
  /** UTC day (YYYY-MM-DD) or hour (ISO timestamp) bucket. */
  date: string;
  totalTokens: number;
  eventCount: number;
}

interface BilledUsage extends CostUsage {
  apiRunCount: number;
  subscriptionRunCount: number;
  subscriptionCachedInputTokens: number;
  subscriptionInputTokens: number;
  subscriptionOutputTokens: number;
}

export interface CostByAgent extends BilledUsage {
  agentId: string;
  agentName: string | null;
  agentIcon: string | null;
  agentRole: AgentRole | null;
  agentStatus: string | null;
}

export interface CostByProviderModel extends BilledUsage, ProviderModel {}

export interface CostByBiller extends BilledUsage {
  biller: string;
  providerCount: number;
  modelCount: number;
}

/** per-agent breakdown by provider + model, for identifying token-hungry agents */
export interface CostByAgentModel extends CostUsage, ProviderModel {
  agentId: string;
  agentName: string | null;
}

/** spend per provider for a fixed rolling time window */
export interface CostWindowSpendRow extends CostUsage {
  provider: string;
  biller: string;
  /** duration label, e.g. "5h", "24h", "7d" */
  window: string;
  /** rolling window duration in hours */
  windowHours: number;
}

/** cost attributed to a project via heartbeat run → activity log → issue → project chain */
export interface CostByProject {
  projectId: string | null;
  projectName: string | null;
  costCents: number;
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
}
