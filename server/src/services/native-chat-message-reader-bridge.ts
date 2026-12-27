import type { RustFoundationActor } from "./rust-actor-envelope.js";
import type { RustFoundationResponse } from "./rust-foundation-bridge.js";
import { signedOrganizationRequest } from "./rust-organization-request.js";

export type NativeChatMessageReaderInput = {
  operation: "read_conversation_messages";
  conversationId: string;
  limit?: number;
  cursor?: string;
  includeTranscript?: boolean;
};

export async function callNativeChatMessages(
  bridge: { nativeChatMessages?: (...args: any[]) => Promise<RustFoundationResponse> } | undefined,
  actor: RustFoundationActor,
  orgId: string,
  input: NativeChatMessageReaderInput,
): Promise<RustFoundationResponse> {
  if (!bridge?.nativeChatMessages) {
    return { status: 503, contentType: "application/json", body: Buffer.from(JSON.stringify({ error: "Rust Native Chat message authority is unavailable" })) };
  }
  try {
    return await bridge.nativeChatMessages(actor, orgId, input);
  } catch {
    return { status: 503, contentType: "application/json", body: Buffer.from(JSON.stringify({ error: "Rust Native Chat message authority is unavailable" })) };
  }
}

export const requestNativeChatMessages = signedOrganizationRequest<NativeChatMessageReaderInput>({
  resource: "runtime-spans",
  action: "runtime.span.read_conversation_messages",
});
