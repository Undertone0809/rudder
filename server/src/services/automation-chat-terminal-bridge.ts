import { setTimeout as delay } from "node:timers/promises";
import { createRustActorEnvelope } from "./rust-actor-envelope.js";
import { RustFoundationBridgeError } from "./rust-foundation-bridge-error.js";

export type SettleAutomationChatTerminal = (input: {
  orgId: string;
  runId: string;
  sourceChatMessageId: string;
  terminalChatMessageId: string;
}) => Promise<void>;

export function createAutomationChatTerminalBridge(options: {
  ensureStarted: () => Promise<void>;
  getBaseUrl: () => string | null;
  actorEnvelopeKey: string;
}): SettleAutomationChatTerminal {
  return async (input) => {
    const path = "/internal/automation-chat-terminal";
    const body = Buffer.from(JSON.stringify(input), "utf8");
    async function send() {
      await options.ensureStarted();
      const baseUrl = options.getBaseUrl();
      if (!baseUrl) throw new RustFoundationBridgeError("request_failed", "Rust foundation bridge is not running");
      const envelope = createRustActorEnvelope({
        actor: { type: "none", source: "none", sessionId: "automation-chat-terminal" },
        allowAnonymous: true,
        organizationId: "automation-chat-terminal",
        method: "POST",
        path,
        action: "automation.chat_terminal.settle",
        body,
        secret: options.actorEnvelopeKey,
      });
      const response = await fetch(`${baseUrl}${path}`, {
        method: "POST",
        body: body as unknown as BodyInit,
        headers: {
          "content-type": "application/json",
          "x-rudder-actor-envelope": JSON.stringify(envelope),
          "x-rudder-request-id": envelope.requestId,
        },
      });
      await response.text();
      return response.status;
    }
    let status = await send().catch(() => 503);
    if (status >= 500) {
      await delay(150);
      status = await send();
    }
    if (status !== 200) {
      throw new RustFoundationBridgeError("request_failed", `Rust Automation terminal settlement returned HTTP ${status}`);
    }
  };
}
