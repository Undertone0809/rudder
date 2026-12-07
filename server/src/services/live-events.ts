import type { LiveEvent, LiveEventType } from "@rudderhq/shared";
import { EventEmitter } from "node:events";
import { createRustLiveEventTransportEnvelope } from "./rust-actor-envelope.js";
import { RustFoundationBridgeError } from "./rust-foundation-bridge-error.js";

type LiveEventPayload = Record<string, unknown>;
type LiveEventListener = (event: LiveEvent) => void;

const emitter = new EventEmitter();
emitter.setMaxListeners(0);

let nextEventId = 0;
const nativeTransportFrames = Symbol("native-live-event-transport");

function toLiveEvent(input: {
  orgId: string;
  type: LiveEventType;
  payload?: LiveEventPayload;
  dedupeKey?: string;
}): LiveEvent {
  nextEventId += 1;
  return {
    id: nextEventId,
    ...(input.dedupeKey ? { dedupeKey: input.dedupeKey } : {}),
    orgId: input.orgId,
    type: input.type,
    createdAt: new Date().toISOString(),
    payload: input.payload ?? {},
  };
}

export function publishLiveEvent(input: {
  orgId: string;
  type: LiveEventType;
  payload?: LiveEventPayload;
  dedupeKey?: string;
}) {
  const event = toLiveEvent(input);
  emitter.emit(input.orgId, event);
  emitter.emit(nativeTransportFrames, event);
  return event;
}

export function publishGlobalLiveEvent(input: {
  type: LiveEventType;
  payload?: LiveEventPayload;
  dedupeKey?: string;
}) {
  const event = toLiveEvent({
    orgId: "*",
    type: input.type,
    payload: input.payload,
    dedupeKey: input.dedupeKey,
  });
  emitter.emit("*", event);
  emitter.emit(nativeTransportFrames, event);
  return event;
}

export function subscribeCompanyLiveEvents(orgId: string, listener: LiveEventListener) {
  emitter.on(orgId, listener);
  return () => emitter.off(orgId, listener);
}

export function subscribeGlobalLiveEvents(listener: LiveEventListener) {
  emitter.on("*", listener);
  return () => emitter.off("*", listener);
}

/** Temporary transport subscription; the supplied frame is never projected here. */
export function subscribeLiveEventTransport(listener: LiveEventListener) {
  emitter.on(nativeTransportFrames, listener);
  return () => emitter.off(nativeTransportFrames, listener);
}

export function subscribeRustLiveEvents(
  getReadyBaseUrl: () => string | null,
  actorEnvelopeKey: string,
  requestTimeoutMs: number,
  onError: (error: unknown, eventType: LiveEventType) => void,
): () => void {
  async function forward(event: LiveEvent) {
    // Ephemeral events never start the native listener or queue a retry.
    const baseUrl = getReadyBaseUrl();
    if (!baseUrl) return;

    const body = Buffer.from(JSON.stringify(event), "utf8");
    const envelope = createRustLiveEventTransportEnvelope({ organizationId: event.orgId, body, secret: actorEnvelopeKey });
    const response = await fetch(`${baseUrl}/internal/live-events/forward`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-rudder-actor-envelope": JSON.stringify(envelope),
        "x-rudder-request-id": envelope.requestId,
      },
      body: body as unknown as BodyInit,
      signal: AbortSignal.timeout(requestTimeoutMs),
    });
    await response.arrayBuffer();
    if (!response.ok) throw new RustFoundationBridgeError("request_failed", "Native live-event transport rejected the legacy frame");
  }

  return subscribeLiveEventTransport((event) => {
    void forward(event).catch((error) => onError(error, event.type));
  });
}
