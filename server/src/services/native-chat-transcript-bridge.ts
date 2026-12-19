import { HttpError } from "../errors.js";
import type { RustFoundationActor } from "./rust-actor-envelope.js";
import type { RustFoundationBridge, RustFoundationResponse } from "./rust-foundation-bridge.js";
import { signedOrganizationRequest } from "./rust-organization-request.js";

export type NativeChatTranscriptInput = {
  operation: "read_message_transcript";
  conversationId: string;
  messageId: string;
  afterSeq?: number;
  limit?: number;
};

export const requestNativeChatTranscript = signedOrganizationRequest<NativeChatTranscriptInput>({
  resource: "runtime-spans",
  action: "runtime.span.read_message_transcript",
});

export async function callNativeChatTranscript(
  bridge: RustFoundationBridge | undefined,
  actor: RustFoundationActor,
  orgId: string,
  input: NativeChatTranscriptInput,
): Promise<RustFoundationResponse> {
  if (!bridge?.nativeChatTranscript) {
    throw new HttpError(503, "Rust Native Chat transcript authority is unavailable");
  }
  try {
    return await bridge.nativeChatTranscript(actor, orgId, input);
  } catch {
    throw new HttpError(503, "Rust Native Chat transcript authority is unavailable");
  }
}
