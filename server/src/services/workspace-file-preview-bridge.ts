import type { Request, Response } from "express";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { HttpError, unauthorized } from "../errors.js";
import { hashBearerToken } from "./board-auth.js";
import { createRustActorEnvelope, type RustFoundationActor } from "./rust-actor-envelope.js";

const RESPONSE_HEADERS = [
  "accept-ranges", "cache-control", "content-disposition", "content-length",
  "content-range", "content-security-policy", "content-type", "x-content-type-options",
] as const;
const UNAVAILABLE = "Rust workspace file preview is unavailable";

type WorkspaceFilePreviewMethod = "GET" | "HEAD";
type WorkspaceFilePreviewCredential =
  | { kind: "bearerKey"; tokenHash: string }
  | { kind: "session" }
  | { kind: "agentJwt"; orgId: string; adapterType: string; expiresAt: number }
  | { kind: "localImplicit" };

type WorkspaceFilePreviewInput = {
  path: string;
  range?: string;
  credential: WorkspaceFilePreviewCredential;
  runId?: string;
};

export type WorkspaceFilePreviewRead = (
  actor: RustFoundationActor, orgId: string, method: WorkspaceFilePreviewMethod,
  input: WorkspaceFilePreviewInput, signal?: AbortSignal,
) => Promise<globalThis.Response>;

export function signedWorkspaceFilePreviewRequest(
  actor: RustFoundationActor, orgId: string, method: WorkspaceFilePreviewMethod,
  input: WorkspaceFilePreviewInput, secret: string,
) {
  const path = `/internal/orgs/${encodeURIComponent(orgId)}/workspace-file-content`;
  const body = Buffer.from(JSON.stringify(input), "utf8");
  const envelope = createRustActorEnvelope({
    actor, organizationId: orgId, method, path, action: "organization.workspace.file_preview", body, secret,
  });
  return {
    path,
    method,
    headers: {
      "x-rudder-workspace-preview": body.toString("base64url"),
      "x-rudder-actor-envelope": JSON.stringify(envelope),
      "x-rudder-request-id": envelope.requestId,
    },
  };
}

function previewCredential(req: Request): WorkspaceFilePreviewCredential {
  const { actor } = req;
  switch (actor.source) {
    case "board_key":
    case "agent_key": {
      const header = req.header("authorization");
      const token = header?.toLowerCase().startsWith("bearer ") ? header.slice(7).trim() : "";
      if (actor.keyId && token) return { kind: "bearerKey", tokenHash: hashBearerToken(token) };
      break;
    }
    case "session":
      if (actor.type === "board" && actor.userId && actor.sessionId) return { kind: "session" };
      break;
    case "agent_jwt":
      if (actor.type === "agent" && actor.agentId && actor.orgId && actor.runId && actor.adapterType
        && actor.credentialExpiresAt !== undefined) {
        return { kind: "agentJwt", orgId: actor.orgId, adapterType: actor.adapterType, expiresAt: actor.credentialExpiresAt };
      }
      break;
    case "local_implicit":
      if (actor.type === "board" && actor.userId === "local-board" && actor.sessionId === "local-implicit") {
        return { kind: "localImplicit" };
      }
      break;
  }
  throw unauthorized();
}

export async function sendWorkspaceFilePreview(
  req: Request, res: Response, read: WorkspaceFilePreviewRead | undefined, orgId: string,
): Promise<void> {
  const credential = previewCredential(req);
  if (!read) throw new HttpError(503, UNAVAILABLE);

  const path = typeof req.query.path === "string" ? req.query.path : "";
  const range = req.header("range");
  const method = req.method === "HEAD" ? "HEAD" : "GET";
  const controller = new AbortController();
  const disconnected = () => controller.abort();
  req.once("aborted", disconnected);
  res.once("close", disconnected);
  try {
    let response: globalThis.Response;
    try {
      response = await read(req.actor, orgId, method, {
        path, range, credential, runId: req.actor.runId,
      }, controller.signal);
    } catch {
      throw new HttpError(503, UNAVAILABLE);
    }

    res.status(response.status);
    for (const name of RESPONSE_HEADERS) {
      const value = response.headers.get(name);
      if (value !== null) res.setHeader(name, value);
    }
    if (method === "HEAD" || response.status === 416 || !response.body || response.headers.get("content-length") === "0") {
      res.end();
      return;
    }
    await pipeline(Readable.fromWeb(response.body as Parameters<typeof Readable.fromWeb>[0]), res, {
      signal: controller.signal,
    });
  } catch (error) {
    if (!controller.signal.aborted) throw error;
  } finally {
    req.off("aborted", disconnected);
    res.off("close", disconnected);
    controller.abort();
  }
}
