import type { Db } from "@rudderhq/db";
import { instanceUserRoles, invites } from "@rudderhq/db";
import type { DeploymentExposure, DeploymentMode } from "@rudderhq/shared";
import { and, count, eq, gt, isNull, sql } from "drizzle-orm";
import { Router } from "express";
import { getVerifiedNativeSessionAssertion } from "../auth/native-session-assertion.js";
import { readPersistedDevServerStatus, toDevServerHealthStatus } from "../dev-server-status.js";
import { resolveEffectiveLocalEnvName, resolveRuntimeOwnerKind } from "../local-runtime.js";
import { instanceSettingsService } from "../services/instance-settings.js";
import { serverVersion } from "../version.js";

export function resolveRuntimeHealthIdentity(opts: {
  instanceId?: string;
  localEnv?: string | null;
  runtimeOwnerKind?: string | null;
}) {
  const instanceId = opts.instanceId ?? process.env.RUDDER_INSTANCE_ID?.trim() ?? "default";
  return {
    version: serverVersion,
    instanceId,
    localEnv: opts.localEnv ?? resolveEffectiveLocalEnvName(instanceId),
    runtimeOwnerKind: resolveRuntimeOwnerKind(opts.runtimeOwnerKind),
  };
}

export function healthRoutes(
  db?: Db,
  opts: {
    deploymentMode: DeploymentMode;
    deploymentExposure: DeploymentExposure;
    authReady: boolean;
    companyDeletionEnabled: boolean;
    instanceId?: string;
    localEnv?: string | null;
    runtimeOwnerKind?: string | null;
  } = {
    deploymentMode: "local_trusted",
    deploymentExposure: "private",
    authReady: true,
    companyDeletionEnabled: true,
  },
) {
  const router = Router();
  const identity = resolveRuntimeHealthIdentity(opts);

  router.get("/", async (req, res) => {
    if (req.originalUrl === "/api/health?rudderPrivateReadiness=1"
      && getVerifiedNativeSessionAssertion(req)?.kind === "none") {
      res.status(204).end();
      return;
    }
    if (!db) {
      res.json({
        status: "ok",
        ...identity,
        uiLocale: "en",
      });
      return;
    }

    const instanceSettings = instanceSettingsService(db);
    const generalSettings = await instanceSettings.getGeneral();

    let bootstrapStatus: "ready" | "bootstrap_pending" = "ready";
    let bootstrapInviteActive = false;
    if (opts.deploymentMode === "authenticated") {
      const roleCount = await db
        .select({ count: count() })
        .from(instanceUserRoles)
        .where(sql`${instanceUserRoles.role} = 'instance_admin'`)
        .then((rows) => Number(rows[0]?.count ?? 0));
      bootstrapStatus = roleCount > 0 ? "ready" : "bootstrap_pending";

      if (bootstrapStatus === "bootstrap_pending") {
        const now = new Date();
        const inviteCount = await db
          .select({ count: count() })
          .from(invites)
          .where(
            and(
              eq(invites.inviteType, "bootstrap_ceo"),
              isNull(invites.revokedAt),
              isNull(invites.acceptedAt),
              gt(invites.expiresAt, now),
            ),
          )
          .then((rows) => Number(rows[0]?.count ?? 0));
        bootstrapInviteActive = inviteCount > 0;
      }
    }

    const persistedDevServerStatus = readPersistedDevServerStatus();
    let devServer: ReturnType<typeof toDevServerHealthStatus> | undefined;
    if (persistedDevServerStatus) {
      devServer = toDevServerHealthStatus(persistedDevServerStatus);
    }

    res.json({
      status: "ok",
      ...identity,
      deploymentMode: opts.deploymentMode,
      deploymentExposure: opts.deploymentExposure,
      authReady: opts.authReady,
      bootstrapStatus,
      bootstrapInviteActive,
      uiLocale: generalSettings.locale,
      features: {
        companyDeletionEnabled: opts.companyDeletionEnabled,
        experimentalPluginsEnabled: generalSettings.experimentalPluginsEnabled,
        experimentalSitesEnabled: generalSettings.experimentalSitesEnabled,
        experimentalGoalsEnabled: generalSettings.experimentalGoalsEnabled,
        experimentalComputerUseEnabled: generalSettings.experimentalComputerUseEnabled,
      },
      ...(devServer ? { devServer } : {}),
    });
  });

  return router;
}
