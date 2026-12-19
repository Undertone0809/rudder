import type {
  AgentRuntimeNetworkSuspension,
  TranscriptEntry,
} from "@rudderhq/agent-runtime-utils";
import {
  addChatMessageSchema,
  chatClientCheckpointSchema,
  chatInlineAnnotationsFromStructuredPayload,
  convertChatToIssueSchema,
  createChatAttachmentMetadataSchema,
  createChatContextLinkSchema,
  createChatFirstTurnSchema,
  resolveChatOperationProposalSchema,
  setChatProjectContextSchema,
  type ChatConversation,
  type ChatMessage,
  type ChatStreamTranscriptEntry,
} from "@rudderhq/shared";
import {
  coalesceChatTranscriptTextEntries,
  withChatTranscriptGenerationProvenance,
} from "@rudderhq/shared/chat-transcript-provenance";
import type { Request, Response } from "express";
import { randomUUID } from "node:crypto";
import { conflict } from "../errors.js";
import { logger } from "../middleware/logger.js";
import { validate } from "../middleware/validate.js";
import { chatAssistantErrorForLog } from "../services/chat-assistant.helpers.js";
import {
  CHAT_ASSISTANT_USER_ERROR_MESSAGE,
  ChatAssistantStreamError,
} from "../services/chat-assistant.js";
import {
  claimChatGeneration,
  getActiveChatGeneration,
  setActiveChatGenerationId,
} from "../services/chat-generation-locks.js";
import { hashChatGenerationBody } from "../services/chat-generation-protocol.js";
import { replayChatStreamMessage } from "../services/chat-message-mutation-fingerprint.js";
import { assertCompanyAccess, getActorInfo } from "./authz.js";
import { annotationSources, turnContextFromUserMessage } from "./chats.annotation-routes.js";
import { isMultipartRequest, uploadedMessageFiles, validateUploadedMessageFiles } from "./chats.helpers.js";
import { chatRuntimeSnapshot } from "./chats.runtime-controls.js";
import { registerChatStopRoute } from "./chats.stop-route.js";
import {
  CHAT_ASSISTANT_RECOVERABLE_FAILURE_FALLBACK_MESSAGE,
  CHAT_ASSISTANT_STOPPED_FALLBACK_MESSAGE,
  normalizeMultipartMessageBody,
  outputAdmissionClosed,
  persistChatStreamUserMessageBeforeGeneration,
  resolveStoppedAssistantState,
  startingChatGenerationGates,
  withMergedChatMessageAttachments,
  type AtomicChatFirstTurn,
  type ChatOutput,
  type ChatStreamRouteContext,
} from "./chats.stream-support.js";
import { registerChatUserStateRoutes } from "./chats.user-state-routes.js";

function writeStreamEvent(
  res: Response,
  event: Record<string, unknown>,
) {
  if (res.writableEnded || res.destroyed) return false;
  res.write(`${JSON.stringify(event)}\n`);
  return true;
}

export function registerChatStreamRoutes(ctx: ChatStreamRouteContext) {
  const {
    router,
    services: { svc, assistantSvc, goalsSvc },
    assertConversationAccess,
    chatForRequest,
    assertNodeChatGenerationAllowed,
    assertChatLocalMutationAllowed,
    assertSideChatMutationAllowed,
    touchSideChat,
    boardUserId,
    runFileUpload,
    conversationRuntime,
    preflightChatDraft,
    logAssistantMessages,
    chatControlCoordinator,
    projectChatOutput,
    assertContextLinksBelongToCompany,
    addUserMessage,
    inlineAnnotations,
    storeUserMessageFiles,
    cleanupStoredUserMessageFiles,
    cleanupUncommittedQueuedAnnotationFiles,
    startChatTitleGeneration,
    attachFile,
    attachFilesToUserMessage,
    logChatActivity,
    loadAssistantInput,
    chatReplyingAgentId,
    convertIssueProposal,
    persistAssistantReply,
    linkChatRunMessages,
    attachGeneratedFilesToPartialMessage,
    persistPartialAssistantMessage,
    persistAssistantFailure,
    recoverableFailurePayload,
    recoverableFailureBody,
    queueRequestActor,
    wakeServerQueue,
    wakeTerminalProjector,
  } = ctx;
  const handleChatMessageStream = async (req: Request, res: Response, atomicFirstTurn?: AtomicChatFirstTurn) => {
    const startStream = (status: number) => {
      res.status(status);
      res.setHeader("Content-Type", "application/x-ndjson; charset=utf-8");
      res.setHeader("Cache-Control", "no-cache, no-transform");
      res.setHeader("X-Accel-Buffering", "no");
    };
    if (isMultipartRequest(req) && !atomicFirstTurn?.uploadPrepared && !await runFileUpload(req, res, "message")) {
      return;
    }

    const normalizedBody = isMultipartRequest(req)
      ? normalizeMultipartMessageBody(req.body as Record<string, unknown> | undefined)
      : (req.body ?? {});
    const inlineAnnotationsProvided = Object.hasOwn(normalizedBody, "inlineAnnotations");
    const parsedBody = addChatMessageSchema.safeParse(normalizedBody);
    if (!parsedBody.success) {
      res.status(400).json({ error: "Invalid chat message", details: parsedBody.error.issues });
      return;
    }
    const messageFiles = uploadedMessageFiles(req);
    const attachmentValidationError = validateUploadedMessageFiles(messageFiles);
    if (attachmentValidationError) {
      res.status(422).json({ error: attachmentValidationError });
      return;
    }
    const conversation = atomicFirstTurn?.conversation
      ?? await assertConversationAccess(req, req.params.id as string);
    if (!conversation) {
      res.status(404).json({ error: "Chat conversation not found" });
      return;
    }
    assertChatLocalMutationAllowed(conversation);
    await assertSideChatMutationAllowed(req, conversation);

    const actor = getActorInfo(req);
    if (actor.actorType === "agent") {
      await assertNodeChatGenerationAllowed(conversation.id);
      if (parsedBody.data.editUserMessageId) {
        res.status(422).json({ error: "Agent-authored chat messages cannot edit operator messages" });
        return;
      }
      res.status(422).json({ error: "Agent-authored chat messages must use the non-stream message endpoint" });
      return;
    }

    if (parsedBody.data.queuedMessageId) {
      res.status(409).json({
        error: "Queued messages are delivered only by Rudder's server-owned Queue worker",
      });
      return;
    }
    const clientMutationId = parsedBody.data.clientMutationId ?? null;
    const clientMutationFingerprint = await replayChatStreamMessage({
      atomicFirstTurn: Boolean(atomicFirstTurn),
      clientMutationId,
      body: parsedBody.data.body,
      editUserMessageId: parsedBody.data.editUserMessageId,
      inlineAnnotationsProvided,
      inlineAnnotations: parsedBody.data.inlineAnnotations,
      modelOverride: parsedBody.data.modelOverride,
      effortOverride: parsedBody.data.effortOverride,
      files: messageFiles,
      orgId: conversation.orgId,
      conversationId: conversation.id,
      lookup: svc.getUserMessageMutationByClientMutationId,
      response: res,
      writeStreamEvent,
    });
    if (clientMutationFingerprint === undefined) return;
    await assertNodeChatGenerationAllowed(conversation.id);
    const preparedAnnotations = !atomicFirstTurn && inlineAnnotationsProvided
      ? await inlineAnnotations.prepare({
        orgId: conversation.orgId,
        conversationId: conversation.id,
        annotations: parsedBody.data.inlineAnnotations ?? [],
        uploadedFileCount: messageFiles.length,
        editUserMessageId: parsedBody.data.editUserMessageId ?? null,
      })
      : null;
    let runtimeSnapshot = atomicFirstTurn?.runtimeSnapshot ?? null;
    if (!atomicFirstTurn) {
      const runtimeOverrideProvided = Object.hasOwn(normalizedBody, "modelOverride")
        || Object.hasOwn(normalizedBody, "effortOverride");
      const assistantAvailability = await conversationRuntime(
        conversation,
        runtimeOverrideProvided ? {
          modelOverride: parsedBody.data.modelOverride ?? null,
          effortOverride: parsedBody.data.effortOverride ?? null,
        } : undefined,
      );
      if (!assistantAvailability.available) {
        res.status(503).json({ error: assistantAvailability.error });
        return;
      }
      runtimeSnapshot = chatRuntimeSnapshot(assistantAvailability);
    }
    if (!runtimeSnapshot) throw new Error("Chat runtime snapshot is unavailable");

    const abortController = new AbortController();
    const releaseGeneration = claimChatGeneration(
      conversation.id,
      abortController,
      null,
      clientMutationId,
    );
    if (!releaseGeneration) {
      if (parsedBody.data.editUserMessageId) {
        res.status(409).json({ error: "Stop the current response before editing this message" });
        return;
      }
      const activeGeneration = getActiveChatGeneration(conversation.id);
      if (clientMutationId && activeGeneration?.clientMutationId === clientMutationId) {
        throw conflict("This message is already being sent. Try again shortly.", {
          code: "chat_send_in_progress",
          phase: "message_acceptance",
        });
      }
      const queueClientMutationId = clientMutationId ?? `stream:${randomUUID()}`;
      const storedQueueFiles = await storeUserMessageFiles(
        conversation,
        messageFiles,
        "chat-queue-annotations",
      );
      let queuedResult;
      try {
        queuedResult = await svc.createQueuedMessageWithStagedAttachments({
          orgId: conversation.orgId,
          conversationId: conversation.id,
          clientMutationId: queueClientMutationId,
          mutationFingerprint: clientMutationFingerprint ?? undefined,
          runtimeSnapshotVersion: 1,
          expectedGenerationId: getActiveChatGeneration(conversation.id)?.generationId ?? null,
          requestActor: queueRequestActor(req),
          payload: {
            body: parsedBody.data.body,
            attachmentIds: [],
            ...(inlineAnnotationsProvided
              ? { inlineAnnotations: preparedAnnotations?.annotations ?? [] }
              : {}),
            skillRefs: [],
            projectId: null,
            accessMode: null,
            ...runtimeSnapshot,
            metadata: {
              source: "stream_endpoint_during_active_generation",
            },
          },
          stagedAttachments: storedQueueFiles.map((attachment) => ({
            ...attachment,
            createdByAgentId: null,
            createdByUserId: actor.actorId,
          })),
          attachmentFileIndexesByAnnotationId:
            preparedAnnotations?.attachmentFileIndexesByAnnotationId ?? new Map(),
        });
      } catch (error) {
        await cleanupUncommittedQueuedAnnotationFiles(
          conversation.orgId,
          queueClientMutationId,
          storedQueueFiles,
        );
        throw error;
      }
      await cleanupUncommittedQueuedAnnotationFiles(
        conversation.orgId,
        queueClientMutationId,
        queuedResult.cleanupAttachments,
      );
      const item = queuedResult.item;
      const queuedAnnotations = item.payload.inlineAnnotations ?? [];
      await logChatActivity(conversation, actor, "chat.queue.created", {
        queuedMessageId: item.id,
        position: item.position,
        annotationCount: item.annotationCount ?? 0,
        ...annotationSources(queuedAnnotations),
      });
      startStream(202);
      res.write(`${JSON.stringify({ type: "queued", item })}\n`);
      res.end();
      return;
    }
    const messagePersistence = await persistChatStreamUserMessageBeforeGeneration({
      atomicFirstTurn,
      messageFiles,
      storeUserMessageFiles,
      cleanupStoredUserMessageFiles,
      conversation,
      body: parsedBody.data.body,
      editUserMessageId: parsedBody.data.editUserMessageId ?? null,
      preparedAnnotations,
      inlineAnnotationsProvided,
      clientMutationId,
      clientMutationFingerprint,
      addUserMessage,
      actor,
      releaseGeneration,
    });
    if (messagePersistence.kind === "error") {
      logger.warn({ err: chatAssistantErrorForLog(messagePersistence.error), conversationId: conversation.id }, "chat user-message persistence failed before generation");
      startStream(201);
      writeStreamEvent(res, { type: "error", error: CHAT_ASSISTANT_USER_ERROR_MESSAGE, messageId: messagePersistence.messageId });
      res.end();
      return;
    }
    if (messagePersistence.kind === "replayed") {
      startStream(200);
      writeStreamEvent(res, { type: "ack", userMessage: messagePersistence.message });
      writeStreamEvent(res, { type: "final", messages: [] });
      res.end();
      return;
    }
    const { userMessage: persistedUserMessage, startupGate } = messagePersistence;
    let generation: { id: string; attemptEpoch?: number };
    try {
      generation = await svc.createGeneration(conversation.orgId, conversation.id);
      setActiveChatGenerationId(conversation.id, generation.id);
      startupGate.resolveGeneration(generation.id);
    } catch (error) {
      startupGate.resolveGeneration(null);
      startingChatGenerationGates.delete(conversation.id);
      releaseGeneration();
      const failurePayload = recoverableFailurePayload(error, null);
      const failureBody = recoverableFailureBody(failurePayload) || CHAT_ASSISTANT_RECOVERABLE_FAILURE_FALLBACK_MESSAGE;
      const failedMessage = await svc.addMessage(conversation.id, {
        orgId: conversation.orgId,
        role: "assistant",
        kind: "message",
        status: "failed",
        body: failureBody,
        structuredPayload: failurePayload,
        replyingAgentId: conversation.preferredAgentId,
        chatTurnId: persistedUserMessage.chatTurnId,
      });
      await logAssistantMessages(conversation, [failedMessage as ChatMessage], conversation.preferredAgentId);
      startStream(201);
      writeStreamEvent(res, {
        type: "ack",
        ...(atomicFirstTurn ? { conversation: atomicFirstTurn.conversation } : {}),
        userMessage: persistedUserMessage,
      });
      writeStreamEvent(res, {
        type: "error",
        error: failureBody,
        messageId: failedMessage.id,
      });
      res.end();
      return;
    }
    if (abortController.signal.aborted && startupGate.stopRequested) {
      await startupGate.stopApplied;
    }

    let assistantConversationForPartial: ChatConversation | null = null;
    let turnContextForPartial: ReturnType<typeof turnContextFromUserMessage> | null = null;
    const transcript: TranscriptEntry[] = [];
    let assistantProgressMessageId: string | null = null;
    let activeChatRunId: string | null = null;
    let generationTerminalStatus: "completed" | "failed" | "stopped" | "aborted" = "failed";
    let generationWaitingForNetwork = false;
    let admittedAssistantBody = "";
    let stopCutoff: { body: string; transcript: TranscriptEntry[] } | null = null;
    let outputAdmissionTail: Promise<void> = Promise.resolve();
    const serializeOutputAdmission = <T>(operation: () => Promise<T>): Promise<T> => {
      const result = outputAdmissionTail.then(operation, operation);
      outputAdmissionTail = result.then(() => undefined, () => undefined);
      return result;
    };
    const freezeStopCutoff = () => {
      if (stopCutoff) return;
      stopCutoff = {
        body: admittedAssistantBody,
        transcript: [...transcript],
      };
    };
    abortController.signal.addEventListener("abort", freezeStopCutoff, { once: true });
    const stoppedState = (fallbackBody: string) => resolveStoppedAssistantState({
      stopCutoff,
      admittedAssistantBody,
      transcript,
      fallbackBody,
    });
    let stoppedPersistencePromise: Promise<ChatMessage | null> | null = null;
    const persistStoppedAssistant = (
      stoppedConversation: ChatConversation,
      replyingAgentId: string | null,
      fallbackBody: string,
    ): Promise<ChatMessage | null> => {
      if (stoppedPersistencePromise) return stoppedPersistencePromise;
      generationTerminalStatus = "stopped";
      stoppedPersistencePromise = (async () => {
        await outputAdmissionTail;
        let frozen = stoppedState(fallbackBody);
        const durableFrozen = await svc.generationProtocol.getFrozenVisibleProjection({
          orgId: conversation.orgId,
          conversationId: conversation.id,
          generationId: generation.id,
        }).catch(() => null);
        if (durableFrozen && durableFrozen.generation.acceptedThroughSeq !== null) {
          frozen = {
            body: durableFrozen.projection.body,
            transcript: durableFrozen.projection.transcript,
          };
        }
        const stoppedBody = frozen.body.trim()
          ? frozen.body
          : (assistantProgressMessageId ? CHAT_ASSISTANT_STOPPED_FALLBACK_MESSAGE : "");
        let stoppedMessage: ChatMessage | null = null;
        let lastProjectionError: unknown;
        for (let attempt = 1; attempt <= 3; attempt += 1) {
          try {
            stoppedMessage = await persistPartialAssistantMessage({
              conversation: stoppedConversation,
              turn: turnContextForPartial,
              transcript: frozen.transcript,
              messageId: assistantProgressMessageId,
              runId: activeChatRunId,
            }, stoppedBody, "stopped", replyingAgentId);
            lastProjectionError = undefined;
            break;
          } catch (error) {
            lastProjectionError = error;
            logger.warn(
              { err: error, conversationId: stoppedConversation.id, attempt },
              "failed to project stopped chat assistant message",
            );
            await Promise.resolve();
          }
        }
        if (lastProjectionError) throw lastProjectionError;
        await linkChatRunMessages(stoppedConversation, activeChatRunId, stoppedMessage ? [stoppedMessage] : []);
        if (stoppedMessage) {
          await logAssistantMessages(stoppedConversation, [stoppedMessage], replyingAgentId);
        }
        if (!clientClosed) {
          writeStreamEvent(res, {
            type: "final",
            messages: stoppedMessage ? [stoppedMessage] : [],
          });
          res.end();
        }
        return stoppedMessage;
      })();
      return stoppedPersistencePromise;
    };
    let clientClosed = false;
    const handleClosed = () => {
      if (clientClosed || res.writableEnded) return;
      clientClosed = true;
    };
    req.on("aborted", handleClosed);
    res.on("close", handleClosed);

    startStream(201);
    res.flushHeaders();

    try {
      let userMessage = persistedUserMessage;
      await touchSideChat(req, conversation);
      if (!parsedBody.data.editUserMessageId) {
        startChatTitleGeneration(
          conversation,
          userMessage,
          atomicFirstTurn
            ? { expectedCurrentTitle: atomicFirstTurn.expectedTitleForAutomaticGeneration }
            : undefined,
        );
      }
      const userAttachments = atomicFirstTurn
        ? await attachFilesToUserMessage(
          conversation,
          userMessage.id,
          messageFiles,
          actor,
        )
        : [];
      if (atomicFirstTurn && atomicFirstTurn.annotationFileIndexesByAnnotationId.size > 0) {
        const currentPayload = userMessage.structuredPayload ?? {};
        const annotations = chatInlineAnnotationsFromStructuredPayload(currentPayload);
        const boundAnnotations = annotations.map((annotation) => ({
          ...annotation,
          attachmentIds: [
            ...annotation.attachmentIds,
            ...(atomicFirstTurn.annotationFileIndexesByAnnotationId.get(annotation.id) ?? []).map((fileIndex) => {
              const attachmentId = userAttachments[fileIndex]?.id;
              if (!attachmentId) throw new Error("Annotation file attachment could not be rebound to the first user message");
              return attachmentId;
            }),
          ],
        }));
        const updatedUserMessage = await svc.updateMessageStructuredPayload(
          conversation.id,
          userMessage.id,
          { ...currentPayload, inlineAnnotations: boundAnnotations },
        );
        if (updatedUserMessage) userMessage = updatedUserMessage as ChatMessage;
      }
      const hydratedUserMessage = withMergedChatMessageAttachments(
        userMessage,
        userAttachments,
      );
      const turn = turnContextFromUserMessage(userMessage);
      turnContextForPartial = turn;
      writeStreamEvent(res, {
        type: "ack",
        userMessage: hydratedUserMessage,
        ...(atomicFirstTurn ? { conversation: atomicFirstTurn.conversation } : {}),
        generationId: generation.id,
        attemptEpoch: generation.attemptEpoch ?? 1,
        generationSeq: 0,
        bodyHash: hashChatGenerationBody(""),
      });

      if (abortController.signal.aborted) {
        generationTerminalStatus = "stopped";
        if (!clientClosed) {
          writeStreamEvent(res, { type: "final", messages: [] });
          res.end();
        }
        return;
      }

      const assistantInput = await loadAssistantInput(conversation, actor);
      assistantConversationForPartial = assistantInput.conversation;
      const activeEpoch = () => Math.max(
        1,
        getActiveChatGeneration(conversation.id)?.attemptEpoch ?? generation.attemptEpoch ?? 1,
      );
      const admit = (output: ChatOutput, resultAgentId?: string | null) =>
        serializeOutputAdmission(async () => {
          if (abortController.signal.aborted) return false;
          const attemptEpoch = activeEpoch();
          let committed;
          try {
            committed = await projectChatOutput({
              conversation,
              generationId: generation.id,
              attemptEpoch,
              turn,
              messageId: assistantProgressMessageId,
              runId: activeChatRunId,
              replyingAgentId: "body" in output ? resultAgentId ?? null : chatReplyingAgentId(assistantInput.conversation),
              previousBody: admittedAssistantBody,
            }, output);
          } catch (error) {
            if (outputAdmissionClosed(error)) return false;
            throw error;
          }
          assistantProgressMessageId = committed.message.id;
          if ("body" in output) {
            admittedAssistantBody = output.body;
            return true;
          }
          const provenance = {
            generationId: generation.id,
            generationSeq: committed.event.generationSeq,
          };
          let event;
          if ("delta" in output) {
            admittedAssistantBody += output.delta;
            event = { type: "assistant_delta", delta: output.delta };
          } else {
            const entry = withChatTranscriptGenerationProvenance(
              output.entry as ChatStreamTranscriptEntry,
              provenance,
            );
            const normalized = coalesceChatTranscriptTextEntries([
              ...(transcript as ChatStreamTranscriptEntry[]),
              entry,
            ]);
            transcript.splice(0, transcript.length, ...(normalized as TranscriptEntry[]));
            event = { type: "transcript_entry", entry };
          }
          if (!abortController.signal.aborted && !clientClosed) {
            writeStreamEvent(res, {
              ...event,
              ...provenance,
              attemptEpoch,
              bodyHash: committed.event.payload.bodyHash,
            });
          }
          return true;
        });

      const streamed = await assistantSvc.streamChatAssistantReply({
        ...assistantInput,
        agentIdSnapshot: runtimeSnapshot.agentId,
        modelSnapshot: runtimeSnapshot.model,
        effortSnapshot: runtimeSnapshot.effort,
        userMessageId: userMessage.id,
        ...turn,
        runContext: { chatGenerationId: generation.id },
        stream: true,
        onRunCreated: (runId: string) => {
          activeChatRunId = runId;
        },
        onWaitingForNetwork: async (suspension: AgentRuntimeNetworkSuspension) => {
          const markWaiting = svc.generationProtocol.markWaitingForNetwork;
          const marked = await markWaiting?.({
            orgId: conversation.orgId,
            conversationId: conversation.id,
            generationId: generation.id,
            expectedAttemptEpoch: generation.attemptEpoch ?? 1,
            suspension: suspension as unknown as Record<string, unknown>,
          });
          const stopped = marked?.stopped === true;
          generationWaitingForNetwork = !stopped;
          if (stopped) {
            generationTerminalStatus = "stopped";
            if (!abortController.signal.aborted) abortController.abort();
          }
          if (stopped || clientClosed) return;
          writeStreamEvent(res, {
            type: "waiting_for_network",
            generationId: generation.id,
            attemptEpoch: generation.attemptEpoch ?? 1,
            generationSeq: admittedAssistantBody ? undefined : 0,
            bodyHash: hashChatGenerationBody(admittedAssistantBody),
          });
        },
        abortSignal: abortController.signal,
        controlCoordinator: chatControlCoordinator(conversation, generation.id),
        onAssistantDelta: async (delta: string) => {
          await admit({ delta });
        },
        onAssistantState: (state: unknown) => serializeOutputAdmission(async () => {
          if (abortController.signal.aborted || clientClosed) return;
          writeStreamEvent(res, {
            type: "assistant_state",
            state,
            generationId: generation.id,
            attemptEpoch: activeEpoch(),
          });
        }),
        onTranscriptEntry: async (entry: TranscriptEntry) => {
          await admit({ entry });
        },
      });

      if (streamed.outcome === "waiting_for_network" && generationWaitingForNetwork) {
        if (!clientClosed) res.end();
        return;
      }
      if (abortController.signal.aborted || streamed.outcome === "stopped") {
        await persistStoppedAssistant(
          assistantInput.conversation,
          streamed.replyingAgentId,
          streamed.partialBody,
        );
        return;
      }

      if (streamed.outcome !== "completed") {
        throw new Error("Chat runtime suspended without recording a network wait");
      }
      const resultAdmission = await admit({
        resultKind: streamed.reply.kind,
        body: streamed.reply.body,
      }, streamed.replyingAgentId);
      if (!resultAdmission) {
        freezeStopCutoff();
        await persistStoppedAssistant(
          assistantInput.conversation,
          streamed.replyingAgentId,
          streamed.partialBody,
        );
        return;
      }

      const createdMessages = await persistAssistantReply(req, actor, streamed, {
        conversation: assistantInput.conversation,
        turn,
        transcript,
        messageId: assistantProgressMessageId,
        runId: activeChatRunId,
      });
      await linkChatRunMessages(assistantInput.conversation, activeChatRunId, createdMessages);
      generationTerminalStatus = "completed";
      await logAssistantMessages(assistantInput.conversation, createdMessages, streamed.replyingAgentId);
      if (!clientClosed) {
        writeStreamEvent(res, {
          type: "final",
          messages: createdMessages.map((message: ChatMessage) => (
            message.role === "assistant"
              ? { ...message, generationId: generation.id }
              : message
          )),
        });
        res.end();
      }
    } catch (err) {
      if (!turnContextForPartial && persistedUserMessage.id) {
        logger.warn({
          err: chatAssistantErrorForLog(err),
          conversationId: conversation.id,
          userMessageId: persistedUserMessage.id,
        }, "chat user message hydration failed after commit");
        if (!clientClosed) {
          writeStreamEvent(res, {
            type: "error",
            error: CHAT_ASSISTANT_USER_ERROR_MESSAGE,
            errorCode: "chat_runtime_exception",
            runId: null,
            messageId: persistedUserMessage.id,
          });
          res.end();
        }
        return;
      }
      if (abortController.signal.aborted) {
        try {
          if (stoppedPersistencePromise) {
            await stoppedPersistencePromise;
          } else {
            await persistStoppedAssistant(
              assistantConversationForPartial ?? conversation,
              chatReplyingAgentId(assistantConversationForPartial ?? conversation),
              "",
            );
          }
        } catch (stopPersistenceError) {
          logger.warn(
            { err: stopPersistenceError, conversationId: conversation.id },
            "failed to persist stopped chat assistant message",
          );
          if (!clientClosed && !res.writableEnded) res.end();
        }
        return;
      }
      generationTerminalStatus = "failed";
      const failureConversation = assistantConversationForPartial ?? conversation;
      const generatedAttachments = err instanceof ChatAssistantStreamError ? err.generatedAttachments : [];
      const failedReplyingAgentId = chatReplyingAgentId(assistantConversationForPartial);
      let failedMessage = await persistAssistantFailure({
        conversation: failureConversation,
        turn: turnContextForPartial,
        transcript,
        messageId: assistantProgressMessageId,
        runId: activeChatRunId,
      }, err, failedReplyingAgentId).catch(() => null);
      await linkChatRunMessages(failureConversation, activeChatRunId, failedMessage ? [failedMessage] : [])
        .catch(() => {});
      failedMessage = await attachGeneratedFilesToPartialMessage(
        failureConversation,
        failedMessage,
        generatedAttachments,
        failedReplyingAgentId,
      ).catch(() => failedMessage);
      if (failedMessage && assistantConversationForPartial) {
        await logAssistantMessages(assistantConversationForPartial, [failedMessage], failedReplyingAgentId).catch(() => {});
      }

      logger.warn({
        err: chatAssistantErrorForLog(err),
        conversationId: conversation.id,
      }, "chat assistant stream failed");
      if (!clientClosed) {
        const recoverableError = err instanceof ChatAssistantStreamError ? err : null;
        writeStreamEvent(res, {
          type: "error",
          error: recoverableError?.userMessage ?? (
            recoverableError ? CHAT_ASSISTANT_RECOVERABLE_FAILURE_FALLBACK_MESSAGE : CHAT_ASSISTANT_USER_ERROR_MESSAGE
          ),
          errorCode: recoverableError?.errorCode ?? "chat_runtime_exception",
          runId: activeChatRunId,
          messageId: failedMessage?.id ?? null,
        });
        res.end();
      }
    } finally {
      abortController.signal.removeEventListener("abort", freezeStopCutoff);
      req.off("aborted", handleClosed);
      res.off("close", handleClosed);
      if (!generationWaitingForNetwork) {
        try {
          const latestGeneration = await svc.getLatestGeneration(conversation.id);
          const expectedAttemptEpoch = latestGeneration?.attemptEpoch
            ?? generation.attemptEpoch
            ?? 1;
          await svc.generationProtocol.recordRuntimeTerminal({
            orgId: conversation.orgId,
            conversationId: conversation.id,
            generationId: generation.id,
            expectedAttemptEpoch,
            finalStatus: generationTerminalStatus,
            terminalReason: (generationTerminalStatus as string) === "stopped"
              ? "operator_stop"
              : generationTerminalStatus,
            payload: {
              assistantMessageId: assistantProgressMessageId,
              runId: activeChatRunId,
            },
          });
          wakeTerminalProjector();
        } catch (error) {
          logger.warn({ err: error, generationId: generation.id }, "failed to record chat generation terminal evidence");
        }
      }
      if (startingChatGenerationGates.get(conversation.id) === startupGate) {
        startingChatGenerationGates.delete(conversation.id);
      }
      releaseGeneration();
      wakeServerQueue();
    }
  };

  router.post("/chats/:id/messages/stream", (req, res) => handleChatMessageStream(req, res));

  router.post("/orgs/:orgId/chats/messages/stream", async (req, res) => {
    const uploadPrepared = isMultipartRequest(req);
    if (uploadPrepared && !await runFileUpload(req, res, "message")) return;
    const parsed = createChatFirstTurnSchema.safeParse(
      uploadPrepared ? normalizeMultipartMessageBody(req.body, true) : (req.body ?? {}),
    );
    if (!parsed.success) {
      res.status(400).json({ error: "Invalid first chat message", details: parsed.error.issues });
      return;
    }
    const messageFiles = uploadedMessageFiles(req);
    const attachmentValidationError = validateUploadedMessageFiles(messageFiles);
    if (attachmentValidationError) {
      res.status(422).json({ error: attachmentValidationError });
      return;
    }
    for (const annotation of parsed.data.inlineAnnotations) {
      for (const fileIndex of annotation.attachmentFileIndexes ?? []) {
        if (fileIndex < 0 || fileIndex >= messageFiles.length) {
          res.status(422).json({ error: "Annotation file index does not match an uploaded file" });
          return;
        }
      }
    }
    const actor = getActorInfo(req);
    if (actor.actorType === "agent") {
      res.status(422).json({ error: "Agent-authored chat messages must use the non-stream message endpoint" });
      return;
    }
    const draft = await preflightChatDraft(req, res, parsed.data);
    if (!draft) return;
    if (!draft.availability.available) {
      res.status(503).json({ error: draft.availability.error });
      return;
    }
    const accepted = await svc.createWithInitialMessage(draft.orgId, {
      messengerGroupId: parsed.data.groupId ?? null,
      messengerGroupUserId: boardUserId(req),
      title: parsed.data.title,
      summary: parsed.data.summary ?? null,
      preferredAgentId: draft.preferredAgentId,
      modelOverride: null,
      effortOverride: null,
      issueCreationMode: parsed.data.issueCreationMode
        ?? draft.organization.defaultChatIssueCreationMode as ChatConversation["issueCreationMode"],
      planMode: parsed.data.planMode ?? false,
      createdByUserId: actor.actorId,
      contextLinks: draft.contextLinks,
      initialClientMutationId: parsed.data.clientMutationId ?? null,
      initialMessage: {
        role: "user",
        kind: "message",
        status: "completed",
        body: parsed.data.body,
        structuredPayload: parsed.data.inlineAnnotations.length > 0
          ? { inlineAnnotations: parsed.data.inlineAnnotations }
          : null,
      },
      activity: actor,
    });
    const conversation = await assistantSvc.enrichConversation(accepted.conversation) as ChatConversation;
    (req.params as Record<string, string>).id = conversation.id;
    await handleChatMessageStream(req, res, {
      conversation,
      userMessage: accepted.message as ChatMessage,
      annotationFileIndexesByAnnotationId: new Map(
        parsed.data.inlineAnnotations.map((annotation) => [
          annotation.id,
          [...(annotation.attachmentFileIndexes ?? [])],
        ]),
      ),
      uploadPrepared,
      expectedTitleForAutomaticGeneration: parsed.data.title
        ? null
        : accepted.conversation.title,
      runtimeSnapshot: chatRuntimeSnapshot(draft.availability, draft.modelOverride),
    });
  });

  router.post("/chats/:id/messages/stream/checkpoint", validate(chatClientCheckpointSchema), async (req, res) => {
    const conversation = await chatForRequest(req, res, "write");
    if (!conversation) return;
    const latestGeneration = await svc.getLatestGeneration(conversation.id);
    if (latestGeneration?.executionAuthority === "native_rust") {
      throw conflict("Client checkpoints for Native Chat must use the Rust control endpoint");
    }
    const checkpoint = await svc.generationProtocol.recordClientCheckpoint({
      orgId: conversation.orgId,
      conversationId: conversation.id,
      generationId: req.body.generationId,
      expectedAttemptEpoch: req.body.attemptEpoch,
      generationSeq: req.body.generationSeq,
      renderedBodyHash: req.body.renderedBodyHash,
    });
    res.json({
      generationId: checkpoint.generation.id,
      generationSeq: checkpoint.generation.lastClientCheckpointSeq,
      advanced: checkpoint.advanced,
    });
  });

  registerChatStopRoute(ctx);

  router.post("/orgs/:orgId/chats/:chatId/attachments", async (req, res) => {
    const orgId = req.params.orgId as string;
    const chatId = req.params.chatId as string;
    assertCompanyAccess(req, orgId);

    const conversation = await assertConversationAccess(req, chatId);
    if (!conversation) {
      res.status(404).json({ error: "Chat conversation not found" });
      return;
    }
    if (conversation.orgId !== orgId) {
      res.status(422).json({ error: "Chat conversation does not belong to organization" });
      return;
    }
    assertChatLocalMutationAllowed(conversation);
    await assertSideChatMutationAllowed(req, conversation);

    if (!await runFileUpload(req, res, "single")) return;
    const file = (req as Request & { file?: { mimetype: string; buffer: Buffer; originalname: string } }).file;
    if (!file) {
      res.status(400).json({ error: "Missing file field 'file'" });
      return;
    }
    const validationError = validateUploadedMessageFiles([file]);
    if (validationError) {
      res.status(422).json({ error: validationError });
      return;
    }

    const parsedMeta = createChatAttachmentMetadataSchema.safeParse(req.body ?? {});
    if (!parsedMeta.success) {
      res.status(400).json({ error: "Invalid attachment metadata", details: parsedMeta.error.issues });
      return;
    }

    const attachment = await attachFile({ orgId, id: chatId }, parsedMeta.data.messageId, file, getActorInfo(req));
    res.status(201).json(attachment);
  });

  router.post("/chats/:id/context-links", validate(createChatContextLinkSchema), async (req, res) => {
    const conversation = await chatForRequest(req, res, "write");
    if (!conversation) return;
    await assertContextLinksBelongToCompany(conversation.orgId, [req.body]);
    const linked = await svc.addContextLink(conversation.id, conversation.orgId, req.body);
    const actor = getActorInfo(req);
    await logChatActivity(conversation, actor, "chat.context_linked", req.body);
    res.status(201).json(linked);
  });

  router.post("/chats/:id/project-context", validate(setChatProjectContextSchema), async (req, res) => {
    const conversation = await chatForRequest(req, res, "write");
    if (!conversation) return;
    const projectId = req.body.projectId ?? null;
    if (projectId) {
      await assertContextLinksBelongToCompany(conversation.orgId, [{
        entityType: "project",
        entityId: projectId,
      }]);
    }
    const messages = await svc.listMessages(conversation.id);
    if (messages.length > 0) {
      res.status(409).json({ error: "Project context is locked after conversation starts" });
      return;
    }

    const updated = await svc.setProjectContextLink(conversation.id, conversation.orgId, projectId);
    if (!updated) {
      res.status(404).json({ error: "Chat conversation not found" });
      return;
    }
    const actor = getActorInfo(req);
    await logChatActivity(conversation, actor, "chat.project_context_updated", { projectId });
    res.json(updated);
  });

  router.post("/chats/:id/convert-to-issue", validate(convertChatToIssueSchema), async (req, res) => {
    const conversation = await chatForRequest(req, res, "write");
    if (!conversation) return;
    const actor = getActorInfo(req);
    if (req.body.proposal?.goalId) {
      const goal = await goalsSvc.getById(req.body.proposal.goalId);
      if (!goal || goal.orgId !== conversation.orgId) {
        res.status(422).json({ error: "Goal must belong to the same organization" });
        return;
      }
    }
    const { issue, systemMessage } = await convertIssueProposal(req, conversation, actor, {
      messageId: req.body.messageId ?? null,
      proposal: req.body.proposal ?? null,
    });
    res.status(201).json({ issue, systemMessage });
  });

  router.post(
    "/chats/:id/messages/:messageId/operation-proposal/resolve",
    validate(resolveChatOperationProposalSchema),
    async (req, res) => {
      const conversation = await chatForRequest(req, res, "write");
      if (!conversation) return;

      const actor = getActorInfo(req);
      const messageId = req.params.messageId as string;
      const resolved = await svc.resolveOperationProposal(conversation.id, messageId, {
        action: req.body.action,
        actorUserId: actor.actorType === "user" ? actor.actorId : null,
        actor: req.actor,
        decisionNote: req.body.decisionNote ?? null,
      });
      res.status(201).json(resolved);
    },
  );

  router.post("/chats/:id/resolve", async (req, res) => {
    const conversation = await chatForRequest(req, res, "write");
    if (!conversation) return;
    const actor = getActorInfo(req);
    const resolved = await svc.resolve(conversation.id, {
      actorType: actor.actorType === "user" ? "human" : actor.actorType,
      actorId: actor.actorId,
    });
    await logChatActivity(conversation, actor, "chat.resolved");
    res.json(resolved ? await assistantSvc.enrichConversation(resolved as ChatConversation) : null);
  });

  registerChatUserStateRoutes(ctx);
}
