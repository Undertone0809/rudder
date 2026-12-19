import { organizationRead } from "./rust-organization-request.js";

export type LiveRunReadInput = {
  issueId: string | null;
  goalId: string | null;
  minCount: number;
};

/** Every legacy and new run uses native selection. A bridge outage must never
 * quietly revive the old Node business query or return an empty success. */
export const sendLiveRunRead = organizationRead<LiveRunReadInput>(
  (bridge) => bridge.liveRunRead,
  "Rust live-run reads are unavailable",
).direct;
