import type { KeepMessengerSavedView, UpdateMessengerSavedView } from "@rudderhq/shared";
import { hostRedactionHints } from "./run-read-bridge.js";
import { organizationRead } from "./rust-organization-request.js";

export type MessengerStateInput =
  | { operation: "savedViewList"; query: { visibility?: "visible" | "hidden" | "all"; limit?: number; offset?: number; primaryRailPinned?: boolean } }
  | { operation: "savedViewGet" | "savedViewDelete"; id: string }
  | { operation: "savedViewKeep"; input: KeepMessengerSavedView }
  | { operation: "savedViewUpdate"; id: string; patch: UpdateMessengerSavedView }
  | { operation: "savedViewReorder"; ids: string[] }
  | { operation: "groupCreate"; name: string; icon: string | null }
  | { operation: "groupUpdate"; groupId: string; patch: { name?: string; icon?: string | null; collapsed?: boolean; pinned?: boolean; sortOrder?: number } }
  | { operation: "groupDelete" | "groupSeparate"; groupId: string }
  | { operation: "groupEntryRemove"; itemKey: string }
  | { operation: "threadUserState"; threadKey: string; pinned?: boolean }
  | { operation: "issueFollow" | "issueUnfollow"; issueId: string };

/** Host identity is ambient effect-adapter context, never a user principal.
 * Rust reads the censorship setting and constructs/persists all audit fields. */
export function messengerAuditContext() {
  return hostRedactionHints();
}

/** Public state operations always select Rust. The existing durable outbox
 * publisher handles committed live events; neither this adapter nor outages
 * may resurrect a Node business query or mutation. */
export const sendMessengerState = organizationRead<MessengerStateInput>(
  (bridge) => bridge.messengerState,
  "Rust Messenger state is unavailable",
).direct;
