import type { Request } from "express";
import { forbidden, unauthorized } from "../errors.js";
import { hashBearerToken } from "../services/board-auth.js";
import type { RustBoardCredential } from "../services/rust-foundation-bridge.js";

export function signedBoardCredential(req: Request): RustBoardCredential {
  const actor = req.actor;
  if (actor.source === "local_implicit" && actor.userId === "local-board" && actor.sessionId === "local-implicit") {
    return { kind: "localImplicit" };
  }
  if (actor.source === "session" && actor.userId && actor.sessionId) return { kind: "session" };
  if (actor.source === "board_key" && actor.userId && actor.keyId) {
    const authorization = req.get("authorization");
    if (authorization?.toLowerCase().startsWith("bearer ")) {
      const token = authorization.slice("bearer ".length).trim();
      if (token) return { kind: "bearerKey", tokenHash: hashBearerToken(token) };
    }
  }
  throw unauthorized();
}

export function assertBoard(req: Request) {
  if (req.actor.type !== "board") {
    throw forbidden("Board access required");
  }
}

export function assertInstanceAdmin(req: Request) {
  assertBoard(req);
  if (req.actor.source === "local_implicit" || req.actor.isInstanceAdmin) {
    return;
  }
  throw forbidden("Instance admin access required");
}

export function assertCompanyAccess(req: Request, orgId: string) {
  if (req.actor.type === "none") {
    throw unauthorized();
  }
  if (req.actor.type === "agent" && req.actor.orgId !== orgId) {
    throw forbidden("Agent key cannot access another organization");
  }
  if (req.actor.type === "board" && req.actor.source !== "local_implicit" && !req.actor.isInstanceAdmin) {
    const allowedCompanies = req.actor.orgIds ?? [];
    if (!allowedCompanies.includes(orgId)) {
      throw forbidden("User does not have access to this organization");
    }
  }
}

export function getAuthorizedOrgScope(req: Request): string[] | undefined {
  if (req.actor.type === "none") {
    throw unauthorized();
  }
  if (req.actor.type === "agent") {
    if (!req.actor.orgId) {
      throw unauthorized();
    }
    return [req.actor.orgId];
  }
  if (req.actor.source === "local_implicit" || req.actor.isInstanceAdmin) {
    return undefined;
  }
  return req.actor.orgIds ?? [];
}

export function getActorInfo(req: Request) {
  if (req.actor.type === "none") {
    throw unauthorized();
  }
  if (req.actor.type === "agent") {
    return {
      actorType: "agent" as const,
      actorId: req.actor.agentId ?? "unknown-agent",
      agentId: req.actor.agentId ?? null,
      runId: req.actor.runId ?? null,
    };
  }

  return {
    actorType: "user" as const,
    actorId: req.actor.userId ?? "board",
    agentId: null,
    runId: req.actor.runId ?? null,
  };
}
