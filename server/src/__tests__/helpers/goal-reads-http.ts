import { agentApiKeys, type Db } from "@rudderhq/db";
import type { GoalActivityTimelinePage, GoalHistoryPage, GoalWorkspaceCard, GoalWorkspaceSummary } from "@rudderhq/shared";
import express from "express";
import { createHash, randomUUID } from "node:crypto";
import request from "supertest";
import { actorMiddleware } from "../../middleware/auth.js";
import { errorHandler } from "../../middleware/error-handler.js";
import { goalRoutes } from "../../routes/goals.js";
import { createRustFoundationBridge } from "../../services/rust-foundation-bridge.js";
import { foundationTestBinary } from "./foundation-test-binary.js";

// Read back the mutation fixtures through the production HTTP routes and Rust SQL.
export function goalReadsHttp(db: Db, databaseUrl: string) {
  const bridge = createRustFoundationBridge({ databaseUrl, mode: "off", binaryPath: foundationTestBinary() });
  const app = express();
  app.use(actorMiddleware(db, { deploymentMode: "authenticated", authRequirement: "required" }));
  app.use("/api", goalRoutes(db, bridge));
  app.use(errorHandler);

  async function asAgent(orgId: string, agentId: string) {
    const token = `goal-reader-${randomUUID()}`;
    await db.insert(agentApiKeys).values({
      orgId, agentId, name: "Goal read fixture", keyHash: createHash("sha256").update(token).digest("hex"),
    });
    async function get<T>(path: string, query: Record<string, string | number> = {}) {
      const response = await request(app).get(path).query(query).set("Authorization", `Bearer ${token}`);
      if (!response.ok) throw Object.assign(new Error(response.body.error), { status: response.status });
      return response.body as T;
    }
    return {
      history: (id: string, { limit, cursor }: { limit?: number; cursor?: string | null }) =>
        get<GoalHistoryPage>(`/api/goals/${id}/history`, { ...(limit !== undefined && { limit }), ...(cursor != null && { cursor }) }),
      timeline: (id: string, limit: number) => get<GoalActivityTimelinePage>(`/api/goals/${id}/timeline`, { limit }),
      workspace: (id: string) => get<GoalWorkspaceSummary>(`/api/goals/${id}/workspace`),
      cards: () => get<GoalWorkspaceCard[]>(`/api/orgs/${orgId}/goals/workspace`),
    };
  }

  return { asAgent, close: () => bridge.close() };
}
