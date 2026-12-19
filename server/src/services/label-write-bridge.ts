import type { Request, Response } from "express";
import { HttpError, unauthorized } from "../errors.js";
import { hashBearerToken } from "./board-auth.js";
import type { RustFoundationActor } from "./rust-actor-envelope.js";
import type { RustFoundationBridge, RustFoundationResponse } from "./rust-foundation-bridge.js";
import { bufferedFoundationRequest } from "./rust-organization-request.js";

type Credential =
  | { kind: "localImplicit" }
  | { kind: "session" }
  | { kind: "bearerKey"; tokenHash: string }
  | { kind: "agentJwt"; orgId: string; adapterType: string; expiresAt: number };

type LabelWrite = { reference: string } & (
  | { operation: "create" | "update"; body: unknown }
  | { operation: "delete" }
);

export type LabelWriteInput = LabelWrite & { credential: Credential; runId?: string };

// Only the Label fields cross the bridge. Preserve non-objects for Rust to validate.
function labelBody(body: unknown): unknown {
  if (!body || typeof body !== "object" || Array.isArray(body)) return body;
  const { name, color } = body as Record<string, unknown>;
  return { name, color };
}

function labelCredential(req: Request): Credential {
  const actor = req.actor;
  switch (actor.source) {
    case "local_implicit":
      return { kind: "localImplicit" };
    case "session":
      return { kind: "session" };
    case "board_key":
    case "agent_key": {
      const authorization = req.get("authorization");
      if (authorization?.toLowerCase().startsWith("bearer ")) {
        const token = authorization.slice("bearer ".length).trim();
        if (token) return { kind: "bearerKey", tokenHash: hashBearerToken(token) };
      }
      break;
    }
    case "agent_jwt":
      if (actor.orgId && actor.adapterType && actor.runId && actor.credentialExpiresAt !== undefined) {
        return { kind: "agentJwt", orgId: actor.orgId, adapterType: actor.adapterType, expiresAt: actor.credentialExpiresAt };
      }
      break;
  }
  throw unauthorized();
}

export async function requestLabelWrite(
  baseUrl: string,
  secret: string,
  actor: RustFoundationActor,
  input: LabelWriteInput,
): Promise<RustFoundationResponse> {
  const path = "/internal/label-writes";
  const method = "POST";
  const command = input.operation === "delete" ? input : { ...input, body: labelBody(input.body) };
  const body = Buffer.from(JSON.stringify(command));
  return bufferedFoundationRequest(baseUrl, secret, {
    actor, organizationId: "label-writes", method, path, action: "label.write", body,
  }, null);
}

export async function sendLabelWrite(
  req: Request,
  res: Response,
  bridge: RustFoundationBridge | undefined,
  input: LabelWrite,
): Promise<void> {
  const credential = labelCredential(req);
  if (!bridge?.labelWrite) throw new HttpError(503, "Rust labels are unavailable");
  let response: RustFoundationResponse;
  try {
    response = await bridge.labelWrite(req.actor, { ...input, credential, runId: req.actor.runId });
  } catch {
    throw new HttpError(503, "Rust labels are unavailable");
  }
  res.status(response.status).set("content-type", response.contentType).send(response.body);
}
