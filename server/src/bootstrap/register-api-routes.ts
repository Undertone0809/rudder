import type { Db } from "@rudderhq/db";
import { Router } from "express";
import { boardMutationGuard } from "../middleware/board-mutation-guard.js";
import { accessRoutes } from "../routes/access.js";
import { activityRoutes } from "../routes/activity.js";
import { agentRoutes } from "../routes/agents.js";
import { aiSearchRoutes } from "../routes/ai-search.js";
import { appBuilderRoutes } from "../routes/app-builder.js";
import { approvalRoutes } from "../routes/approvals.js";
import { assetRoutes } from "../routes/assets.js";
import { automationRoutes } from "../routes/automations.js";
import { browserRoutes } from "../routes/browser.js";
import { calendarRoutes } from "../routes/calendar.js";
import type { ChatBackgroundRuntime } from "../routes/chat-background-runtime.js";
import { chatRoutes } from "../routes/chats.js";
import { computerRoutes } from "../routes/computer.js";
import { costRoutes } from "../routes/costs.js";
import { dashboardRoutes } from "../routes/dashboard.js";
import { runWorkspaceRoutes } from "../routes/execution-workspaces.js";
import { goalRoutes } from "../routes/goals.js";
import { healthRoutes } from "../routes/health.js";
import { instanceSettingsRoutes } from "../routes/instance-settings.js";
import { integrationRoutes } from "../routes/integrations.js";
import { issueRoutes } from "../routes/issues.js";
import { localAccountAuthRoutes } from "../routes/local-account-auth.js";
import { managedMcpAgentBindingRoutes } from "../routes/managed-mcp-agent-bindings.js";
import { managedMcpConnectionRoutes } from "../routes/managed-mcp-connections.js";
import { messengerRoutes } from "../routes/messenger.js";
import { onboardingRoutes } from "../routes/onboarding.js";
import { organizationSkillRoutes } from "../routes/organization-skills.js";
import { organizationRoutes } from "../routes/orgs.js";
import { productAnalyticsRoutes } from "../routes/product-analytics.js";
import { projectRoutes } from "../routes/projects.js";
import { requestRoutes } from "../routes/requests.js";
import { rudderPluginRoutes } from "../routes/rudder-plugins.js";
import { runIntelligenceRoutes } from "../routes/run-intelligence.js";
import { secretRoutes } from "../routes/secrets.js";
import { sidebarBadgeRoutes } from "../routes/sidebar-badges.js";
import { websiteMetadataRoutes } from "../routes/website-metadata.js";
import { rudderPluginService } from "../services/rudder-plugins.js";
import type { RustFoundationBridge } from "../services/rust-foundation-bridge.js";
import type { WorkspaceWebPreviewRuntime } from "../services/workspace-web-preview.js";
import type { RudderAppOptions } from "./types.js";

export function registerApiRoutes(
  db: Db,
  opts: RudderAppOptions,
  workspacePreview?: WorkspaceWebPreviewRuntime,
  chatBackgroundRuntime?: ChatBackgroundRuntime,
  rustFoundationBridge?: RustFoundationBridge,
) {
  if (rustFoundationBridge?.settleAutomationChatTerminal) opts.registerAutomationChatTerminal?.(rustFoundationBridge.settleAutomationChatTerminal);
  const api = Router();
  const pluginMcpOptions = {
    deploymentMode: opts.deploymentMode,
    allowlists: opts.mcpDeploymentAllowlists ?? {
      httpOrigins: [],
      stdioCommands: [],
      stdioWorkingDirectories: [],
      stdioEnvironmentNames: [],
    },
    hostEnv: opts.mcpHostEnv ?? process.env,
  };
  const pluginProjectionService = rudderPluginService(db, pluginMcpOptions);

  api.use(boardMutationGuard());
  // A configured native lifecycle is the sole writer for these four routes.
  // Do not retain a private Node fallback if Rust rejects or loses a request.
  if (opts.localAccountExchangePolicy && opts.instanceId && !opts.rustPublicIngress?.localAccountLifecycle) {
    api.use(localAccountAuthRoutes(db, {
      installationId: opts.instanceId,
      exchangePolicy: opts.localAccountExchangePolicy,
      sessionRevocation: opts.localAccountSessionRevocation,
    }));
  }
  api.use(
    "/health",
    healthRoutes(db, {
      deploymentMode: opts.deploymentMode,
      deploymentExposure: opts.deploymentExposure,
      authReady: opts.authReady,
      companyDeletionEnabled: opts.companyDeletionEnabled,
      instanceId: opts.instanceId,
      localEnv: opts.localEnv,
      runtimeOwnerKind: opts.runtimeOwnerKind,
    }),
  );
  api.use(
    "/orgs",
    organizationRoutes(db, opts.storageService, workspacePreview, rustFoundationBridge, {
      nativeResourceRoutes: Boolean(opts.rustPublicIngress),
      nativeOrganizationWrites: Boolean(opts.rustPublicIngress),
    }),
  );
  api.use("/orgs", aiSearchRoutes(db));
  api.use(organizationSkillRoutes(db));
  api.use(agentRoutes(
    db,
    opts.storageService,
    rustFoundationBridge,
    Boolean(opts.rustPublicIngress?.identityAuth),
  ));
  api.use(managedMcpAgentBindingRoutes(db));
  api.use(assetRoutes(db, opts.storageService));
  api.use(projectRoutes(db, rustFoundationBridge, {
    nativeProjectReads: Boolean(opts.rustPublicIngress),
  }));
  api.use(appBuilderRoutes(db, {
    onAppChanged: (orgId) => pluginProjectionService.syncLocalApps(orgId),
  }));
  api.use(onboardingRoutes(db, rustFoundationBridge));
  api.use(productAnalyticsRoutes(db));
  api.use(issueRoutes(db, opts.storageService, rustFoundationBridge, {
    nativeApprovalReads: Boolean(opts.rustPublicIngress),
  }));
  api.use(messengerRoutes(db, rustFoundationBridge));
  api.use(chatRoutes(
    db,
    opts.storageService,
    chatBackgroundRuntime,
    opts.registerNetworkWaitingRunHandler,
    rustFoundationBridge,
  ));
  api.use(automationRoutes(db, rustFoundationBridge));
  api.use(calendarRoutes(db, rustFoundationBridge));
  api.use(runWorkspaceRoutes(db, rustFoundationBridge));
  api.use(integrationRoutes(db));
  api.use(managedMcpConnectionRoutes(db, {
    deploymentMode: opts.deploymentMode,
    serverPort: opts.serverPort,
    authPublicBaseUrl: opts.authPublicBaseUrl,
    allowlists: opts.mcpDeploymentAllowlists ?? {
      httpOrigins: [],
      stdioCommands: [],
      stdioWorkingDirectories: [],
      stdioEnvironmentNames: [],
    },
    hostEnv: opts.mcpHostEnv ?? process.env,
  }));
  api.use(goalRoutes(db, rustFoundationBridge, {
    nativeGoalWrites: Boolean(opts.rustPublicIngress),
  }));
  api.use(approvalRoutes(db, rustFoundationBridge, {
    nativeApprovalReads: Boolean(opts.rustPublicIngress),
  }));
  api.use(requestRoutes(db, rustFoundationBridge));
  api.use(secretRoutes(db, rustFoundationBridge));
  api.use(costRoutes(db, rustFoundationBridge));
  api.use(activityRoutes(db, rustFoundationBridge));
  api.use(runIntelligenceRoutes(db));
  api.use(dashboardRoutes(db, rustFoundationBridge));
  api.use(sidebarBadgeRoutes(db));
  api.use(websiteMetadataRoutes());
  api.use(instanceSettingsRoutes(db, { deploymentMode: opts.deploymentMode, instanceId: opts.instanceId }));
  api.use(browserRoutes(db, { deploymentMode: opts.deploymentMode, rustFoundationBridge }));
  api.use(computerRoutes(db, { deploymentMode: opts.deploymentMode }));
  api.use(rudderPluginRoutes(db, pluginMcpOptions));
  api.use(
    accessRoutes(db, {
      deploymentMode: opts.deploymentMode,
      deploymentExposure: opts.deploymentExposure,
      bindHost: opts.bindHost,
      allowedHostnames: opts.allowedHostnames,
      nativeCliAuthOwner: Boolean(opts.rustPublicIngress),
    })
  );

  return api;
}
