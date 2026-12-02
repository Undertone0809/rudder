import { authUsers, boardApiKeys, organizationMemberships, type Db } from "@rudderhq/db";
import type {
  KeepMessengerSavedView,
  ListMessengerSavedViewsQuery,
  MessengerSavedView,
  MessengerSavedViewKeepResult,
  MessengerSavedViewPage,
  UpdateMessengerSavedView,
} from "@rudderhq/shared";
import express from "express";
import { createHash, randomUUID } from "node:crypto";
import request from "supertest";
import { actorMiddleware } from "../../middleware/auth.js";
import { errorHandler } from "../../middleware/error-handler.js";
import { messengerRoutes } from "../../routes/messenger.js";
import { createRustFoundationBridge } from "../../services/rust-foundation-bridge.js";

type HttpJson<T> = T extends Date ? string : T extends object ? { [K in keyof T]: HttpJson<T[K]> } : T;

// Existing service fixtures use synthetic owner IDs. Give each one a real Board
// credential so Saved View operations exercise their supported public interface.
export function savedViewsHttpFixture(db: Db, databaseUrl: string) {
  const bridge = createRustFoundationBridge({ databaseUrl, mode: "off" });
  const app = express();
  app.use(express.json());
  app.use(actorMiddleware(db, { deploymentMode: "authenticated", authRequirement: "required" }));
  app.use("/api", messengerRoutes(db, bridge));
  app.use(errorHandler);
  const credentials = new Map<string, Promise<string>>();
  async function issueToken(orgId: string, userId: string) {
    const token = `messenger-fixture-${randomUUID()}`;
    await db.transaction(async (tx) => {
      const now = new Date();
      await tx.insert(authUsers).values({
        id: userId, name: userId, email: `${userId}@example.test`, createdAt: now, updatedAt: now,
      }).onConflictDoNothing();
      await tx.insert(organizationMemberships).values({ orgId, principalId: userId, principalType: "user", status: "active" }).onConflictDoNothing();
      await tx.insert(boardApiKeys).values({ userId, name: "Saved View fixture", keyHash: createHash("sha256").update(token).digest("hex") });
    });
    return token;
  }
  async function send<T>(method: "get" | "post" | "patch" | "delete", orgId: string, userId: string, suffix: string, body?: object) {
    const key = JSON.stringify([orgId, userId]);
    if (!credentials.has(key)) credentials.set(key, issueToken(orgId, userId));
    const token = await credentials.get(key)!;
    const req = request(app)[method](`/api/orgs/${orgId}/messenger/saved-views${suffix}`).set("Authorization", `Bearer ${token}`);
    const response = await (body ? req.send(body) : req);
    if (!response.ok) throw Object.assign(new Error(response.body.error), { status: response.status });
    return response.body as HttpJson<T>;
  }
  return {
    close: () => bridge.close(),
    list: (org: string, user: string, options: Partial<ListMessengerSavedViewsQuery> = {}) =>
      send<MessengerSavedViewPage>("get", org, user, `?${new URLSearchParams(Object.entries(options).map(([k, v]) => [k, String(v)]))}`),
    get: (org: string, user: string, id: string) => send<MessengerSavedView>("get", org, user, `/${id}`),
    keep: (org: string, user: string, input: KeepMessengerSavedView) => send<MessengerSavedViewKeepResult>("post", org, user, "/keep", input),
    update: (org: string, user: string, id: string, patch: UpdateMessengerSavedView) => send<MessengerSavedView>("patch", org, user, `/${id}`, patch),
    reorder: (org: string, user: string, ids: string[]) => send<MessengerSavedViewPage>("patch", org, user, "/reorder", { ids }),
    remove: (org: string, user: string, id: string) => send<MessengerSavedView>("delete", org, user, `/${id}`),
  };
}
