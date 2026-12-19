import { stopChatGenerationSchema } from "@rudderhq/shared";
import { randomUUID } from "node:crypto";
import { conflict } from "../errors.js";
import {
  cancelActiveChatGeneration,
  getActiveChatGeneration,
} from "../services/chat-generation-locks.js";
import {
  startingChatGenerationGates,
  type ChatStreamRouteContext,
} from "./chats.stream-support.js";

export function registerChatStopRoute(ctx: ChatStreamRouteContext) {
  const {
    router,
    services: { svc },
    chatForRequest,
    wakeTerminalProjector,
  } = ctx;

  router.post("/chats/:id/messages/stream/stop", async (req, res) => {
    const parsed = stopChatGenerationSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({ error: "Invalid chat Stop request", details: parsed.error.issues });
      return;
    }
    const conversation = await chatForRequest(req, res, "write");
    if (!conversation) return;
    const latestGeneration = await svc.getLatestGeneration(conversation.id);
    if (latestGeneration?.executionAuthority === "native_rust") {
      throw conflict("Native Chat Stop must use the Rust control endpoint");
    }

    const controlActionId = parsed.data.controlActionId ?? randomUUID();
    const startupGate = startingChatGenerationGates.get(conversation.id) ?? null;
    let startupStopRequested = false;
    let startupInterruptRequested = false;
    try {
      let active = getActiveChatGeneration(conversation.id);
      if (active && !active.generationId && startupGate) {
        startupStopRequested = true;
        startupGate.stopRequested = true;
        startupInterruptRequested = cancelActiveChatGeneration(conversation.id);
        const startupGenerationId = await startupGate.generationReady;
        active = startupGenerationId ? getActiveChatGeneration(conversation.id) : null;
        if (!startupGenerationId) {
          res.json({
            stopped: startupInterruptRequested,
            controlActionId,
            generationId: null,
            disposition: startupInterruptRequested ? "startup_cancelled" : "interrupted_unverified",
          });
          return;
        }
      }
      const latestActiveGeneration = active?.generationId
        ? null
        : await svc.getLatestActiveGeneration(conversation.id);
      const generationId = parsed.data.expectedGenerationId
        ?? active?.generationId
        ?? latestActiveGeneration?.id
        ?? null;
      if (!generationId) {
        res.json({
          stopped: false,
          controlActionId,
          generationId: null,
          disposition: "no_active_generation",
        });
        return;
      }

      const readCheckpoint = async () => {
        const checkpoint = await svc.generationProtocol.getLatestVisibleCheckpoint({
          orgId: conversation.orgId,
          conversationId: conversation.id,
          generationId,
        });
        if (checkpoint.generation.runtimeTerminalAt && !parsed.data.controlActionId) {
          wakeTerminalProjector();
          res.json({ stopped: false, controlActionId, generationId, disposition: "no_active_generation" });
          return null;
        }
        return checkpoint;
      };
      let durableCheckpoint = await readCheckpoint();
      if (!durableCheckpoint) return;
      const expectedAttemptEpoch = parsed.data.expectedAttemptEpoch
        ?? durableCheckpoint.generation.attemptEpoch;
      const requestedControlVersion = parsed.data.expectedControlVersion
        ?? durableCheckpoint.generation.controlVersion;
      const requestedRenderSeq = parsed.data.lastCommittedRenderSeq
        ?? durableCheckpoint.generationSeq;
      const requestedBodyHash = parsed.data.renderedBodyHash
        ?? durableCheckpoint.bodyHash;
      let stop: Awaited<ReturnType<typeof svc.generationProtocol.beginStopAction>> | null = null;
      for (let attempt = 0; attempt < 2 && !stop; attempt += 1) {
        try {
          stop = await svc.generationProtocol.beginStopAction({
            orgId: conversation.orgId,
            conversationId: conversation.id,
            controlActionId,
            expectedGenerationId: generationId,
            expectedAttemptEpoch,
            expectedControlVersion: requestedControlVersion,
            admissionControlVersion: attempt === 0
              ? requestedControlVersion
              : durableCheckpoint.generation.controlVersion,
            requestedRenderSeq,
            requestedBodyHash,
          });
        } catch (error) {
          const status = error && typeof error === "object" && "status" in error
            ? Number((error as { status?: unknown }).status)
            : null;
          if (attempt > 0 || status !== 409) throw error;
          durableCheckpoint = await readCheckpoint();
          if (!durableCheckpoint) return;
          if (durableCheckpoint.generation.attemptEpoch !== expectedAttemptEpoch) throw error;
        }
      }
      if (!stop) throw new Error("Failed to establish the chat Stop cutoff");
      const wasWaitingForNetwork = durableCheckpoint.generation.status === "waiting_for_network";
      if (
        stop.idempotent
        && parsed.data.expectedControlVersion !== undefined
        && stop.action.expectedControlVersion !== parsed.data.expectedControlVersion
      ) {
        throw conflict("Control action id was already used for a different Stop request");
      }

      if (stop.outcome === "completion_committed") {
        res.json({
          stopped: false,
          controlActionId,
          generationId,
          disposition: "completion_committed",
        });
        return;
      }

      const cutoff = {
        controlActionId,
        generationId,
        acceptedThroughSeq: stop.action.acceptedThroughSeq,
        frozenBodyHash: stop.action.frozenBodyHash,
      };
      const alreadyStopped = stop.generation.status === "stopped" || stop.action.localDisposition === "stopped";
      if (stop.outcome === "already_terminal") {
        wakeTerminalProjector();
        res.json({
          ...cutoff,
          stopped: alreadyStopped,
          disposition: alreadyStopped ? "stopped" : "no_active_generation",
        });
        return;
      }
      if (stop.idempotent && stop.generation.runtimeTerminalAt) {
        wakeTerminalProjector();
        res.json({ ...cutoff, stopped: true, disposition: alreadyStopped ? "stopped" : "stopping" });
        return;
      }

      const interrupted = startupInterruptRequested || cancelActiveChatGeneration(conversation.id);
      if (stop.outcome === "stop_in_progress" && !stop.generation.runtimeTerminalAt) {
        res.json({ ...cutoff, stopped: Boolean(interrupted), disposition: "stopping" });
        return;
      }

      const verified = startupStopRequested || wasWaitingForNetwork;
      if (verified || !interrupted) {
        await svc.generationProtocol.recordRuntimeTerminal({
          orgId: conversation.orgId,
          conversationId: conversation.id,
          generationId,
          expectedAttemptEpoch: stop.generation.attemptEpoch,
          finalStatus: verified ? "stopped" : "interrupted_unverified",
          terminalReason: verified ? "operator_stop" : "stop_without_local_runtime_owner",
          controlActionId,
        });
        wakeTerminalProjector();
      }
      // A startup Stop still reports the local interrupt while its gate settles.
      if (startupStopRequested || (!wasWaitingForNetwork && interrupted)) {
        res.json({ ...cutoff, stopped: Boolean(interrupted), disposition: "stopping" });
      } else {
        res.json({
          ...cutoff,
          stopped: wasWaitingForNetwork,
          disposition: wasWaitingForNetwork ? "stopped" : "interrupted_unverified",
        });
      }
    } finally {
      if (startupStopRequested) startupGate?.resolveStopApplied();
    }
  });
}
