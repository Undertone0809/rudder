import type { Db } from "@rudderhq/db";
import type { Response as ExpressResponse } from "express";
import { randomUUID } from "node:crypto";
import { HttpError } from "../errors.js";
import { createRustActorEnvelope, type RustFoundationActor } from "./rust-actor-envelope.js";
import { RustFoundationBridgeError } from "./rust-foundation-bridge-error.js";
import type { RustFoundationBridge, RustFoundationResponse } from "./rust-foundation-bridge.js";

export type OrganizationRequest<Input> = (
  baseUrl: string,
  secret: string,
  timeoutMs: number,
  actor: RustFoundationActor,
  orgId: string,
  input: Input,
) => Promise<RustFoundationResponse>;

type EnvelopeInput = Parameters<typeof createRustActorEnvelope>[0];
export type FoundationRequest = Omit<EnvelopeInput, "secret" | "method" | "body"> & (
  | { method: "GET" }
  | { method: "POST" | "PATCH" | "DELETE"; body: Buffer }
);

/** Sign before entering the transport catch. GET signs an empty buffer but
 * sends no entity. Mutations send the original signed bytes without re-encoding. */
export function signFoundationRequest(baseUrl: string, secret: string, request: FoundationRequest) {
  const { method, path, idempotencyKey, requestId = randomUUID() } = request;
  const body = request.method === "GET" ? Buffer.alloc(0) : request.body;
  const envelope = createRustActorEnvelope({ ...request, body, secret, requestId });
  return (options: { contentType?: string; signal?: AbortSignal } = {}) => {
    const headers: Record<string, string> = {};
    if (method !== "GET") headers["content-type"] = options.contentType ?? "application/json";
    headers["x-rudder-actor-envelope"] = JSON.stringify(envelope);
    headers["x-rudder-request-id"] = requestId;
    if (idempotencyKey !== undefined) headers["x-rudder-idempotency-key"] = idempotencyKey;
    return fetch(`${baseUrl}${path}`, {
      method,
      headers,
      ...(method === "GET" ? {} : { body: body as unknown as BodyInit }),
      ...("signal" in options ? { signal: options.signal } : {}),
    });
  };
}

export async function readFoundationResponse(response: Response): Promise<RustFoundationResponse> {
  return {
    status: response.status,
    contentType: response.headers.get("content-type") ?? "application/json",
    body: Buffer.from(await response.arrayBuffer()),
  };
}

/** Only transport and body-read errors are wrapped. Some callers propagate them directly.
 * A null timeout keeps admitted writes waiting for the native outcome. */
export async function bufferedFoundationRequest(
  baseUrl: string,
  secret: string,
  request: FoundationRequest,
  timeoutMs: number | null,
  failureMessage?: string,
): Promise<RustFoundationResponse> {
  const send = signFoundationRequest(baseUrl, secret, request);
  try {
    const response = await send(timeoutMs === null ? undefined : { signal: AbortSignal.timeout(timeoutMs) });
    return await readFoundationResponse(response);
  } catch (cause) {
    if (!failureMessage) throw cause;
    throw new RustFoundationBridgeError("request_failed", failureMessage, { cause });
  }
}

/** For signed, timeout-bound JSON POSTs with a buffered response. */
export function signedOrganizationRequest<Input>(options: {
  resource: string;
  action: string;
  failureMessage?: string;
  payload?: (input: Input) => unknown;
}): OrganizationRequest<Input> {
  return async (baseUrl, secret, timeoutMs, actor, orgId, input) => {
    const path = `/internal/orgs/${encodeURIComponent(orgId)}/${options.resource}`;
    const body = Buffer.from(JSON.stringify(options.payload ? options.payload(input) : input), "utf8");
    return bufferedFoundationRequest(baseUrl, secret, {
      actor, organizationId: orgId, method: "POST", path, action: options.action, body,
    }, timeoutMs, options.failureMessage);
  };
}

type ReadCall<Input> = (actor: RustFoundationActor, orgId: string, input: Input) => Promise<RustFoundationResponse>;
type DateContextQuery = (db: Db) => PromiseLike<ReadonlyArray<Record<string, unknown>>>;
type ReadArgs<Input> = [
  res: ExpressResponse,
  bridge: RustFoundationBridge | undefined,
  actor: RustFoundationActor,
  orgId: string,
  input: Input,
];

/** The public routes have two existing outage contracts. Routes with an
 * error code send JSON directly, the others delegate to Express's HttpError
 * handler. Only the timezone-aware calls may query the connection metadata. */
export function organizationRead<Input>(
  select: (bridge: RustFoundationBridge) => ReadCall<Input> | undefined,
  message: string,
  code?: string,
) {
  function reject(res: ExpressResponse, reason: "unavailable" | "request_failed"): void {
    if (!code) throw new HttpError(503, message);
    res.status(503).json({ error: message, code: `rust_foundation_${code}_read_${reason}` });
  }

  async function send(
    dateContext: (() => ReturnType<DateContextQuery>) | null,
    ...[res, bridge, actor, orgId, input]: ReadArgs<Input>
  ): Promise<void> {
    if (!bridge || !select(bridge)) return reject(res, "unavailable");
    let response: RustFoundationResponse;
    try {
      let timezone: string | undefined;
      if (dateContext) {
        const [row] = await dateContext();
        if (typeof row?.timezone !== "string") throw new Error("Missing database date context");
        timezone = row.timezone;
      }
      // Re-read after the asynchronous metadata lookup and retain the bridge receiver.
      const call = select(bridge);
      if (!call) throw new Error(message);
      response = await call.call(bridge, actor, orgId, dateContext ? { ...input, legacyDateTimezone: timezone } : input);
    } catch {
      return reject(res, "request_failed");
    }
    if (code) res.status(response.status).set("content-type", response.contentType).send(response.body);
    else res.status(response.status).type(response.contentType).send(response.body);
  }

  // Preserve the existing argument order at every route boundary.
  return {
    direct: (...args: ReadArgs<Input>) => send(null, ...args),
    withLeadingDb: (query: DateContextQuery) => (db: Db, ...args: ReadArgs<Input>) =>
      send(() => query(db), ...args),
    withTrailingDb: (query: DateContextQuery) =>
      (...[res, bridge, actor, orgId, input, db]: [...ReadArgs<Input>, db: Db]) =>
        send(() => query(db), res, bridge, actor, orgId, input),
  };
}
