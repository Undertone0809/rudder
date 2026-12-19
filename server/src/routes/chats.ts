import type {
  AgentRuntimeNetworkSuspension,
  TranscriptEntry,
} from "@rudderhq/agent-runtime-utils";
import type { Db } from "@rudderhq/db";
import {
  addChatMessageSchema,
  cancelChatQueuedMessageSchema,
  chatAutomationCreateFromStructuredPayload,
  chatDraftSchema,
  createChatConversationSchema,
  createChatQueuedMessageSchema,
  createSideChatSchema,
  forkChatConversationSchema,
  parseShortRef,
  steerChatQueuedMessageSchema,
  updateChatConversationSchema,
  updateChatQueuedMessageSchema,
  type AgentRuntimeType,
  type ChatAttachment,
  type ChatContextLink,
  type ChatControlDisposition,
  type ChatConversation,
  type ChatMessage,
  type ChatQueueRequestActor,
} from "@rudderhq/shared";
import { Router, type Request, type Response } from "express";
import multer from "multer";
import { randomUUID } from "node:crypto";
import { MAX_ATTACHMENT_BYTES } from "../attachment-types.js";
import type { NetworkWaitingRun } from "../bootstrap/types.js";
import { conflict, forbidden, HttpError, notFound, unauthorized, unprocessable } from "../errors.js";
import { logger } from "../middleware/logger.js";
import { validate } from "../middleware/validate.js";
import { createAutomationFromHost } from "../services/automation-write-bridge.js";
import { chatAgentRunService } from "../services/chat-agent-runs.js";
import { buildChatNativeSteerFeedback } from "../services/chat-assistant.annotations.js";
import {
  CHAT_ASSISTANT_USER_ERROR_MESSAGE,
  chatAssistantErrorForLog,
  chatAssistantService,
  ChatAssistantStreamError,
  prepareChatAttachmentReferences,
  userVisiblePartialBodyFromError,
  type ChatAssistantResult,
  type ChatGeneratedAttachment,
} from "../services/chat-assistant.js";
import {
  cancelAndReleaseActiveChatGeneration,
  claimChatGeneration,
  createChatRuntimeControlCoordinator,
  getActiveChatGeneration,
  hasActiveChatGeneration,
  interruptActiveChatGeneration,
  steerActiveChatGeneration
} from "../services/chat-generation-locks.js";
import { hashChatGenerationBody } from "../services/chat-generation-protocol.js";
import { chatInlineAnnotationService } from "../services/chat-inline-annotations.js";
import { chatMessageMutationFingerprint, replayChatMessageMutation } from "../services/chat-message-mutation-fingerprint.js";
import { chatSteerMessageService } from "../services/chat-steer-messages.js";
import {
  buildChatTitlePromptFromMessages,
  chatTitleGenerationService,
} from "../services/chat-title-generation.js";
import { chatWorkManifestService } from "../services/chat-work-manifest.js";
import {
  accessService,
  agentService,
  chatService,
  goalService,
  heartbeatService,
  issueService,
  logActivity,
  operatorProfileService,
  organizationService,
  productIntelligenceService,
  projectService,
  sideChatService,
} from "../services/index.js";
import {
  NETWORK_WAIT_EXHAUSTED_ERROR,
  NETWORK_WAIT_EXHAUSTED_ERROR_CODE,
  NETWORK_WAIT_UNSAFE_ERROR_CODE,
} from "../services/runtime-kernel/heartbeat.core.js";
import { runtimeResultText, sanitizeGeneratedTitle } from "../services/title-generation.js";
import type { StorageService } from "../storage/types.js";
import { assertBoard, assertCompanyAccess, getActorInfo, getAuthorizedOrgScope } from "./authz.js";
import {
  createChatBackgroundRuntime,
  type ChatBackgroundRuntime,
  type ChatBackgroundTimer,
} from "./chat-background-runtime.js";
import { wakeIssueAssigneeAfterChatConversion } from "./chat-issue-assignment-wakeup.js";
import {
  createChatAnnotationRouteHelpers,
  turnContextFromUserMessage,
  type ChatTurnContext,
} from "./chats.annotation-routes.js";
import { attachGeneratedChatFiles } from "./chats.generated-attachments.js";
import {
  isMultipartRequest,
  positiveIntegerQuery,
  uploadedMessageFiles,
  validateUploadedMessageFiles,
} from "./chats.helpers.js";
import { registerChatMessageQueryRoutes } from "./chats.message-query-routes.js";
import { createChatDraftPreflight } from "./chats.preflight.js";
import {
  chatRuntimeInvocationSnapshot,
  chatRuntimeSnapshot,
  prepareChatConversationPatch,
  queuedChatRuntimeInvocationSnapshot,
} from "./chats.runtime-controls.js";
import { registerChatStreamRoutes } from "./chats.stream-routes.js";
import {
  CHAT_ASSISTANT_RECOVERABLE_FAILURE_FALLBACK_MESSAGE,
  CHAT_ASSISTANT_STOPPED_FALLBACK_MESSAGE,
  type ChatOutput,
} from "./chats.stream-support.js";

function chatVisibleOutputAdmissionClosed(error: unknown) {
  return error instanceof HttpError
    && error.status === 409
    && error.message === "Chat-visible output admission is closed for this generation";
}

type ChatRouteServices = {
  svc: ReturnType<typeof chatService>;
  assistantSvc: ReturnType<typeof chatAssistantService>;
  goalsSvc: ReturnType<typeof goalService>;
};

type ChatRouteOptions = [
  backgroundRuntime?: ChatBackgroundRuntime,
  registerNetworkWaitingRunHandler?: (handler: (run: NetworkWaitingRun) => Promise<boolean>) => void,
  rustFoundationBridge?: Parameters<typeof chatService>[2],
  nativeLocalChatOwner?: "rust",
];

export function chatRoutes(db: Db, storage: StorageService, ...options: ChatRouteOptions) {
  const context = createChatRouteContext(db, storage, ...options);
  registerChatStreamRoutes(context);
  return context.router;
}

export type ChatStreamRouteContext = ReturnType<typeof createChatRouteContext>;

function createChatRouteContext(db: Db, storage: StorageService, ...options: ChatRouteOptions) {
  const [
    backgroundRuntime = createChatBackgroundRuntime(),
    registerNetworkWaitingRunHandler,
    rustFoundationBridge,
    nativeLocalChatOwner,
  ] = options;
  const router = Router();
  const svc = chatService(db, storage, rustFoundationBridge);
  const organizationsSvc = organizationService(db);
  const issuesSvc = issueService(db, storage);
  const projectsSvc = projectService(db);
  const agentsSvc = agentService(db);
  const goalsSvc = goalService(db);
  const access = accessService(db);
  const assistantSvc = chatAssistantService(db, storage, {
    nativeLocalChatOwner: nativeLocalChatOwner ?? (rustFoundationBridge?.nativeChatHostEnabled ? "rust" : undefined),
  });
  const chatRunsSvc = chatAgentRunService(db);
  const workManifestSvc = chatWorkManifestService(db);
  const operatorProfiles = operatorProfileService(db);
  let recoverNetworkWaitingChatRun: ((run: NetworkWaitingRun) => Promise<boolean>) | null = null;
  const heartbeat = heartbeatService(db, {
    onNetworkWaitingRun: async (run) => {
      if (!recoverNetworkWaitingChatRun) return false;
      return recoverNetworkWaitingChatRun(run);
    },
  });
  const productIntelligence = productIntelligenceService(db);
  const chatTitles = chatTitleGenerationService({ chats: svc, productIntelligence });
  const steerMessages = chatSteerMessageService(db);
  const sideChats = sideChatService(db);
  const inlineAnnotations = chatInlineAnnotationService(db);
  const {
    assertContextLinksBelongToCompany,
    preflightChatDraft,
  } = createChatDraftPreflight({
    organizations: organizationsSvc,
    issues: issuesSvc,
    projects: projectsSvc,
    agents: agentsSvc,
    goals: goalsSvc,
    assistant: assistantSvc,
  });
  const {
    addAgentAuthoredMessage,
    addUserMessage,
    attachFile,
    attachFilesToUserMessage,
    logChatActivity,
    cleanupStoredUserMessageFiles,
    storeUserMessageFiles,
  } = createChatAnnotationRouteHelpers({
    db,
    storage,
    chats: svc,
    logActivity,
    assertLocalMutationAllowed: assertChatLocalMutationAllowed,
  });

  const upload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: MAX_ATTACHMENT_BYTES, files: 1 },
  });
  const messageUpload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: MAX_ATTACHMENT_BYTES, files: 10 },
  });

  router.param("id", async (req, _res, next, rawId) => {
    try {
      if (parseShortRef(rawId)?.kind !== "chat") {
        next();
        return;
      }
      const resolved = await svc.resolveByReference(rawId, getAuthorizedOrgScope(req));
      if (resolved.ambiguous) {
        throw conflict(`Chat reference ${rawId} is ambiguous; use a longer reference or the full UUID`);
      }
      if (!resolved.conversation) throw notFound("Chat conversation not found");
      req.params.id = resolved.conversation.id;
      next();
    } catch (error) {
      next(error);
    }
  });

  async function runFileUpload(req: Request, res: Response, kind: "single" | "message" | "queue") {
    try {
      await new Promise<void>((resolve, reject) => {
        const middleware = kind === "single" ? upload.single("file") : messageUpload.array("files", 10);
        middleware(req, res, (error: unknown) => error ? reject(error) : resolve());
      });
      return true;
    } catch (error) {
      // Queue requests use the server's multipart error handler.
      if (kind === "queue" || !(error instanceof multer.MulterError)) throw error;
      if (error.code === "LIMIT_FILE_SIZE") {
        res.status(422).json({ error: `Attachment exceeds ${MAX_ATTACHMENT_BYTES} bytes` });
      } else {
        res.status(400).json({ error: error.message });
      }
      return false;
    }
  }

  function parseQueuedMultipartBody(
    body: Record<string, unknown> | undefined,
    mode: "create" | "update",
  ) {
    const raw = { ...(body ?? {}) };
    let payload: Record<string, unknown> = {};
    if (typeof raw.payload === "string") {
      try {
        const parsed = JSON.parse(raw.payload);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          payload = parsed as Record<string, unknown>;
        }
      } catch {
        return null;
      }
    } else if (raw.payload && typeof raw.payload === "object" && !Array.isArray(raw.payload)) {
      payload = raw.payload as Record<string, unknown>;
    } else {
      const payloadKeys = [
        "body",
        "inlineAnnotations",
        "projectId",
        "skillRefs",
        "accessMode",
        "model",
        "effort",
        "metadata",
      ] as const;
      for (const key of payloadKeys) {
        if (Object.hasOwn(raw, key)) payload[key] = raw[key];
      }
    }
    for (const key of ["inlineAnnotations", "skillRefs", "metadata"]) {
      if (typeof payload[key] !== "string") continue;
      try {
        payload[key] = JSON.parse(payload[key] as string);
      } catch {
        return null;
      }
    }
    if (mode === "create") {
      return {
        clientMutationId: raw.clientMutationId,
        expectedGenerationId:
          typeof raw.expectedGenerationId === "string" && raw.expectedGenerationId.trim()
            ? raw.expectedGenerationId
            : null,
        payload,
      };
    }
    const version = typeof raw.version === "string" ? Number(raw.version) : raw.version;
    return { version, payload };
  }

  async function cleanupCommittedQueuedAnnotationAssets(
    orgId: string,
    queueItemId: string,
    cleanupAttachments: Array<{ assetId: string; objectKey: string }>,
  ) {
    const deletedAssetIds: string[] = [];
    for (const attachment of cleanupAttachments) {
      try {
        await storage.deleteObject(orgId, attachment.objectKey);
        deletedAssetIds.push(attachment.assetId);
      } catch (error) {
        logger.warn(
          { err: error, queuedMessageId: queueItemId, assetId: attachment.assetId },
          "failed to delete orphaned queued annotation asset",
        );
      }
    }
    if (deletedAssetIds.length > 0) {
      await svc.finalizeQueuedAnnotationAssetCleanup({ orgId, assetIds: deletedAssetIds });
    }
  }

  async function cleanupUncommittedQueuedAnnotationFiles(
    orgId: string,
    queueMutationId: string,
    attachments: Array<{ objectKey: string }>,
  ) {
    await Promise.all(attachments.map((attachment) =>
      storage.deleteObject(orgId, attachment.objectKey).catch((error) => {
        logger.warn(
          { err: error, queueMutationId },
          "failed to compensate an uncommitted queued annotation object",
        );
      }),
    ));
  }

  async function assertConversationAccess(
    req: Request,
    conversationId: string,
    expectedOrgId?: string,
  ) {
    const conversation = await svc.getById(conversationId) as ChatConversation | null;
    if (
      !conversation
      || (expectedOrgId !== undefined && conversation.orgId !== expectedOrgId)
    ) return null;
    assertCompanyAccess(req, conversation.orgId);
    await sideChats.assertAccessible(
      conversation,
      req.actor.type === "board" ? (req.actor.userId ?? "local-board") : null,
    );
    return conversation;
  }

  async function chatForRequest(req: Request, res: Response, mode: "read" | "write" = "read") {
    const conversation = await assertConversationAccess(req, req.params.id as string);
    if (!conversation) {
      res.status(404).json({ error: "Chat conversation not found" });
      return null;
    }
    if (mode === "write") {
      assertChatLocalMutationAllowed(conversation);
      await assertSideChatMutationAllowed(req, conversation);
    }
    return conversation;
  }

  function boardUserId(req: Request) {
    assertBoard(req);
    return req.actor.userId ?? "local-board";
  }

  function canCreateAgentsLegacy(agent: { permissions: Record<string, unknown> | null | undefined; role: string }) {
    if (agent.role === "ceo") return true;
    if (!agent.permissions || typeof agent.permissions !== "object") return false;
    return Boolean((agent.permissions as Record<string, unknown>).canCreateAgents);
  }

  async function assertNodeChatGenerationAllowed(conversationId: string) {
    const latest = await svc.getLatestGeneration(conversationId);
    if (latest?.executionAuthority === "native_rust") {
      throw conflict("This chat is controlled by the Rust Native Chat runtime");
    }
  }

  function assertChatLocalMutationAllowed(conversation: ChatConversation) {
    if (conversation.mutability === "external_bound_chat") {
      throw conflict("Fork this Feishu chat to continue in Rudder");
    }
  }

  async function assertSideChatMutationAllowed(req: Request, conversation: ChatConversation) {
    await sideChats.assertMutable(
      conversation,
      req.actor.type === "board" ? boardUserId(req) : null,
    );
  }

  async function touchSideChat(req: Request, conversation: ChatConversation) {
    await sideChats.touch(
      conversation,
      req.actor.type === "board" ? boardUserId(req) : null,
    );
  }

  function isTitleOnlyChatUpdate(body: Record<string, unknown>) {
    const keys = Object.keys(body);
    return keys.length === 1 && keys[0] === "title";
  }

  const startChatTitleGeneration = chatTitles.startAutomaticGeneration;

  async function generateChatTitle(orgId: string, prompt: string) {
    const result = await productIntelligence.execute({
      orgId,
      purpose: "lightweight",
      feature: "chat_title",
      prompt,
    });
    return sanitizeGeneratedTitle(runtimeResultText(result));
  }

  async function assertCanAssignTasks(req: Request, orgId: string) {
    assertCompanyAccess(req, orgId);
    if (req.actor.type === "board") {
      if (req.actor.source === "local_implicit" || req.actor.isInstanceAdmin) return;
      const allowed = await access.canUser(orgId, req.actor.userId, "tasks:assign");
      if (!allowed) throw forbidden("Missing permission: tasks:assign");
      return;
    }
    if (req.actor.type === "agent") {
      if (!req.actor.agentId) throw forbidden("Agent authentication required");
      const allowedByGrant = await access.hasPermission(orgId, "agent", req.actor.agentId, "tasks:assign");
      if (allowedByGrant) return;
      const actorAgent = await agentsSvc.getById(req.actor.agentId);
      if (actorAgent && actorAgent.orgId === orgId && canCreateAgentsLegacy(actorAgent)) return;
      throw forbidden("Missing permission: tasks:assign");
    }
    throw unauthorized();
  }

  async function logAssistantMessages(
    conversation: ChatConversation,
    messages: ChatMessage[],
    agentId: string | null,
  ) {
    await Promise.all(messages.map((message) =>
      logActivity(db, {
        orgId: conversation.orgId,
        actorType: "system",
        actorId: "chat-assistant",
        agentId: agentId ?? null,
        runId: null,
        action: "chat.message_added",
        entityType: "chat",
        entityId: conversation.id,
        details: {
          messageId: message.id,
          role: message.role,
          kind: message.kind,
          status: message.status,
          preview: message.body.slice(0, 280),
        },
      }),
    ));
  }

  function conversationRuntime(
    conversation: ChatConversation,
    overrides?: { modelOverride: string | null; effortOverride: string | null },
  ) {
    return overrides
      ? assistantSvc.getDraftChatAssistantAvailability({
          orgId: conversation.orgId,
          preferredAgentId: conversation.preferredAgentId,
          modelOverride: overrides.modelOverride,
          effortOverride: overrides.effortOverride,
          contextLinks: conversation.contextLinks,
          planMode: conversation.planMode,
        })
      : assistantSvc.getChatAssistantAvailability(conversation);
  }

  type ActorInfo = ReturnType<typeof getActorInfo>;

  function queueRequestActor(req: Request): ChatQueueRequestActor {
    if (req.actor.type === "agent") {
      return {
        type: "agent",
        source: req.actor.source === "agent_jwt" ? "agent_jwt" : "agent_key",
        orgId: req.actor.orgId,
        agentId: req.actor.agentId,
        runId: req.actor.runId,
        adapterType: req.actor.adapterType,
      };
    }
    if (req.actor.type !== "board") throw unauthorized();
    return {
      type: "board",
      source: req.actor.source === "local_implicit"
        ? "local_implicit"
        : req.actor.source === "board_key"
          ? "board_key"
          : "session",
      userId: req.actor.userId,
      orgIds: req.actor.orgIds,
      isInstanceAdmin: req.actor.isInstanceAdmin,
      runId: req.actor.runId,
    };
  }

  function requestForQueuedActor(
    requestActor: ChatQueueRequestActor | null | undefined,
    orgId: string,
  ): Request {
    if (!requestActor) {
      throw new Error("Queued chat continuation is missing its authenticated request actor");
    }
    if (requestActor.type === "agent") {
      if (!requestActor.agentId || requestActor.orgId !== orgId) {
        throw new Error("Queued chat continuation has an invalid agent actor scope");
      }
      return {
        actor: {
          type: "agent",
          source: requestActor.source === "agent_jwt" ? "agent_jwt" : "agent_key",
          orgId,
          agentId: requestActor.agentId,
          runId: requestActor.runId,
          adapterType: requestActor.adapterType,
        },
      } as unknown as Request;
    }
    const source = requestActor.source === "local_implicit"
      ? "local_implicit"
      : requestActor.source === "board_key"
        ? "board_key"
        : "session";
    const orgIds = requestActor.orgIds ?? [];
    if (source !== "local_implicit" && !requestActor.isInstanceAdmin && !orgIds.includes(orgId)) {
      throw new Error("Queued chat continuation has an invalid board actor scope");
    }
    return {
      actor: {
        type: "board",
        source,
        userId: requestActor.userId,
        orgIds,
        isInstanceAdmin: requestActor.isInstanceAdmin,
        runId: requestActor.runId,
      },
    } as unknown as Request;
  }

  async function loadAssistantInput(conversation: ChatConversation, actor: ActorInfo) {
    const freshConversation = await svc.getById(conversation.id);
    const hydratedConversation = await assistantSvc.enrichConversation((freshConversation ?? conversation) as ChatConversation);
    const rawMessages = await svc.listMessages(conversation.id);
    const freshMessages = rawMessages.filter((m) => !m.supersededAt);
    const operatorProfile =
      actor.actorType === "user"
        ? await operatorProfiles.get(actor.actorId)
        : null;
    const issueLabels = await issuesSvc.listLabels(conversation.orgId);

    return {
      conversation: hydratedConversation,
      messages: freshMessages as ChatMessage[],
      contextLinks: (hydratedConversation.contextLinks ?? conversation.contextLinks) as ChatContextLink[],
      issueLabels,
      operatorProfile,
    };
  }

  function chatReplyingAgentId(conversation: ChatConversation | null | undefined) {
    return conversation?.chatRuntime?.runtimeAgentId ?? conversation?.preferredAgentId ?? null;
  }

  function proposedIssuePayload(structuredPayload: Record<string, unknown> | null | undefined) {
    if (!structuredPayload) return structuredPayload ?? null;
    return structuredPayload.issueProposal
      && typeof structuredPayload.issueProposal === "object"
      && !Array.isArray(structuredPayload.issueProposal)
      && structuredPayload.issueProposal !== null
        ? structuredPayload.issueProposal as Record<string, unknown>
        : structuredPayload;
  }

  function proposalAssignsOrReviewsIssue(proposal: Record<string, unknown> | null | undefined) {
    if (!proposal) return false;
    return ["assigneeAgentId", "assigneeUserId", "reviewerAgentId", "reviewerUserId"].some((key) => {
      const value = proposal[key];
      return typeof value === "string" && value.trim().length > 0;
    });
  }

  async function proposedIssuePayloadForConversion(
    conversationId: string,
    input: {
      messageId?: string | null;
      proposal?: Record<string, unknown> | null;
    },
  ) {
    if (input.proposal) return proposedIssuePayload(input.proposal);
    if (input.messageId) {
      const message = await svc.getMessage(conversationId, input.messageId);
      return proposedIssuePayload(message?.structuredPayload ?? null);
    }
    const messages = await svc.listMessages(conversationId);
    const message = [...messages].reverse().find((entry) => entry.kind === "issue_proposal");
    return proposedIssuePayload(message?.structuredPayload ?? null);
  }

  const assistantActor = { actorType: "system", actorId: "chat-assistant" } as const;

  async function convertIssueProposal(
    req: Request,
    conversation: ChatConversation,
    actor: ActorInfo,
    input: {
      messageId: string | null;
      proposal: Record<string, unknown> | null;
      automatic?: { agentId: string | null; turn: ChatTurnContext };
    },
  ) {
    const { messageId, proposal, automatic } = input;
    const proposed = await proposedIssuePayloadForConversion(
      conversation.id,
      automatic ? { proposal } : { proposal, messageId },
    );
    if (proposalAssignsOrReviewsIssue(proposed)) await assertCanAssignTasks(req, conversation.orgId);
    const issue = await svc.convertToIssue(conversation.id, {
      actorUserId: actor.actorType === "user" ? actor.actorId : null,
      messageId,
      ...(automatic ? { createdByAgentId: automatic.agentId } : { proposal }),
    });
    const requester = automatic ? assistantActor : actor;
    await wakeIssueAssigneeAfterChatConversion({
      db,
      heartbeat,
      issue,
      reason: "issue_assigned",
      mutation: automatic ? "chat_auto_create" : "chat_convert",
      contextSource: automatic ? "chat.auto_create" : "chat.convert_to_issue",
      requestedByActorType: requester.actorType,
      requestedByActorId: requester.actorId,
    });
    const issueDetails = { issueId: issue.id, issueIdentifier: issue.identifier };
    const systemMessage = await svc.addMessage(conversation.id, {
      orgId: conversation.orgId,
      role: "system",
      kind: "system_event",
      body: `Created issue ${issue.identifier ?? issue.id} from this chat conversation.`,
      structuredPayload: { eventType: "issue_created", ...issueDetails },
      ...automatic?.turn,
    });
    await logChatActivity(conversation, requester, "chat.issue_converted", {
      ...issueDetails,
      ...(automatic ? { source: "auto_create" } : { messageId, systemMessageId: systemMessage.id }),
    });
    return { issue, systemMessage };
  }

  async function chatIssueProposalNeedsOperatorLabelSelection(
    orgId: string,
    proposedByAgentId: string | null | undefined,
    proposal: Record<string, unknown> | null | undefined,
  ) {
    if (!proposedByAgentId) return false;
    const labelIds = Array.isArray(proposal?.labelIds)
      ? proposal.labelIds.filter((value): value is string => typeof value === "string" && value.trim().length > 0)
      : [];
    if (labelIds.length > 0) return false;
    const labels = await issuesSvc.listLabels(orgId);
    return labels.length >= 5;
  }

  type ReplyTarget = {
    conversation: ChatConversation;
    turn: ChatTurnContext | null;
    transcript: TranscriptEntry[];
    runId: string | null;
    messageId?: string | null;
    persistTranscript?: boolean;
  };
  type AssistantKind = Exclude<ChatAssistantResult["kind"], "automation_create">;

  async function saveAssistantMessage(target: ReplyTarget, input: {
    kind: AssistantKind;
    body: string;
    structuredPayload: Record<string, unknown> | null;
    replyingAgentId: string | null;
    status?: "failed" | "stopped";
    approvalId?: string | null;
  }) {
    const { conversation, turn, messageId, runId } = target;
    const chatTurnId = turn?.chatTurnId ?? randomUUID();
    const turnVariant = turn?.turnVariant ?? 0;
    const fields = {
      kind: input.kind,
      body: input.body,
      structuredPayload: input.structuredPayload,
      replyingAgentId: input.replyingAgentId,
      ...(target.persistTranscript ? { transcript: target.transcript } : {}),
      ...(input.status ? { status: input.status } : { approvalId: input.approvalId ?? null }),
    };
    if (messageId) {
      const updated = await svc.updateMessage(conversation.id, messageId, {
        ...fields,
        status: input.status ?? "completed",
        runId: runId ?? undefined,
      });
      if (updated) return updated as ChatMessage;
    }
    return svc.addMessage(conversation.id, {
      ...fields,
      orgId: conversation.orgId,
      role: "assistant",
      runId: runId ?? null,
      chatTurnId,
      turnVariant,
    }) as Promise<ChatMessage>;
  }

  async function persistAssistantReply(
    req: Request,
    actor: ActorInfo,
    result: { reply: ChatAssistantResult; replyingAgentId: string | null },
    target: ReplyTarget & { turn: ChatTurnContext },
  ) {
    const { conversation, turn } = target;
    const {
      reply: assistantReply,
      replyingAgentId = assistantReply.replyingAgentId ?? chatReplyingAgentId(conversation),
    } = result;
    const createdMessages: ChatMessage[] = [];
    const save = async (
      kind: AssistantKind,
      structuredPayload = assistantReply.structuredPayload ?? null,
      approvalId?: string,
    ) => {
      const message = await saveAssistantMessage(target, {
        kind,
        body: assistantReply.body,
        structuredPayload,
        approvalId,
        replyingAgentId,
      });
      createdMessages.push(await attachGeneratedChatFiles({
        assistantReply,
        generatedAttachments: assistantReply.generatedAttachments,
        message,
        conversation,
        replyingAgentId,
        storage,
        chats: svc,
      }));
      return message;
    };

    if (assistantReply.kind === "automation_create") {
      if (conversation.planMode) {
        throw new Error("Plan mode cannot create automations");
      }
      const automationCreate = chatAutomationCreateFromStructuredPayload(assistantReply.structuredPayload);
      if (!automationCreate) {
        throw new Error("automation_create assistant response is missing a valid automationCreate payload");
      }
      if (!replyingAgentId) {
        throw new Error("automation_create requires a selected chat agent");
      }
      const scheduleTrigger = {
        kind: "schedule" as const,
        enabled: automationCreate.schedule.enabled,
        cronExpression: automationCreate.schedule.cronExpression,
        timezone: automationCreate.schedule.timezone,
      };
      const { automation, triggers } = await createAutomationFromHost(rustFoundationBridge, {
        organizationId: conversation.orgId,
        definition: {
          projectId: automationCreate.projectId ?? null,
          goalId: automationCreate.goalId ?? null,
          parentIssueId: automationCreate.parentIssueId ?? null,
          title: automationCreate.title,
          description: automationCreate.instructions ?? null,
          assigneeAgentId: replyingAgentId,
          priority: automationCreate.priority,
          status: automationCreate.status,
          concurrencyPolicy: automationCreate.concurrencyPolicy,
          catchUpPolicy: automationCreate.catchUpPolicy,
          outputMode: automationCreate.outputMode,
          chatConversationId: null,
          notifyOnIssueCreated: false,
        },
        triggers: [scheduleTrigger],
        origin: {
          kind: "chat",
          agentId: replyingAgentId,
          userId: actor.actorType === "user" ? actor.actorId : null,
          runId: actor.runId,
          conversationId: conversation.id,
        },
      });
      const trigger = triggers[0]!;

      await save("message", {
        ...(assistantReply.structuredPayload ?? {}),
        automationCreated: { automationId: automation.id, triggerId: trigger.id },
      });

      const systemMessage = await svc.addMessage(conversation.id, {
        orgId: conversation.orgId,
        role: "system",
        kind: "system_event",
        body: `Created automation "${automation.title}" from this chat conversation.`,
        structuredPayload: {
          eventType: "automation_created",
          automationId: automation.id,
          automationTitle: automation.title,
          triggerId: trigger.id,
          triggerKind: trigger.kind,
          cronExpression: trigger.cronExpression,
          timezone: trigger.timezone,
        },
        ...turn,
      });
      createdMessages.push(systemMessage as ChatMessage);
      await logChatActivity(conversation, assistantActor, "chat.automation_created", {
        automationId: automation.id,
        triggerId: trigger.id,
        source: "automation_create",
      });
      return createdMessages;
    }

    if (assistantReply.kind === "issue_proposal") {
      const issueProposalStructuredPayload = assistantReply.structuredPayload ?? null;
      const proposalPayload = proposedIssuePayload(issueProposalStructuredPayload);
      const needsOperatorLabelSelection = await chatIssueProposalNeedsOperatorLabelSelection(
        conversation.orgId,
        replyingAgentId,
        proposalPayload,
      );
      const shouldAutoCreateIssue =
        !needsOperatorLabelSelection
        && !conversation.planMode
        && conversation.issueCreationMode === "auto_create";
      if (shouldAutoCreateIssue) {
        const message = await save("issue_proposal");
        const { systemMessage } = await convertIssueProposal(req, conversation, actor, {
          messageId: message.id,
          proposal: issueProposalStructuredPayload,
          automatic: { agentId: replyingAgentId, turn },
        });
        createdMessages.push(systemMessage as ChatMessage);
        return createdMessages;
      }

      const approval = await svc.createProposalApproval(conversation.orgId, {
        type: "chat_issue_creation",
        requestedByUserId: actor.actorType === "user" ? actor.actorId : null,
        payload: {
          chatConversationId: conversation.id,
          proposedByAgentId: replyingAgentId,
          proposedIssue: proposalPayload,
        },
      });

      await save("issue_proposal", issueProposalStructuredPayload, approval.id);
      return createdMessages;
    }

    if (assistantReply.kind === "operation_proposal") {
      const approval = await svc.createProposalApproval(conversation.orgId, {
        type: "chat_operation",
        requestedByUserId: actor.actorType === "user" ? actor.actorId : null,
        payload: {
          chatConversationId: conversation.id,
          proposedByAgentId: replyingAgentId,
          operationProposal:
            assistantReply.structuredPayload &&
            typeof assistantReply.structuredPayload.operationProposal === "object" &&
            assistantReply.structuredPayload.operationProposal !== null
              ? assistantReply.structuredPayload.operationProposal
              : assistantReply.structuredPayload,
        },
      });
      await save("operation_proposal", {
        ...(assistantReply.structuredPayload ?? {}),
        operationProposalState: {
          status: "pending",
          decisionNote: null,
          decidedByUserId: null,
          decidedAt: null,
        },
      }, approval.id);
      return createdMessages;
    }

    await save(assistantReply.kind === "ask_user" ? "ask_user" : "message");
    return createdMessages;
  }

  async function attachGeneratedFilesToPartialMessage(
    conversation: ChatConversation,
    message: ChatMessage | null,
    generatedAttachments: ChatGeneratedAttachment[] | undefined,
    replyingAgentId: string | null,
  ) {
    if (!message || !generatedAttachments || generatedAttachments.length === 0) return message;
    const attachments: ChatAttachment[] = [];
    const publishableAttachments = generatedAttachments.filter(
      (generated) => generated.source !== "codex_inline_visual" && generated.source !== "rudder_inline_visual",
    );
    for (const generated of publishableAttachments) {
      if (generated.body.length > MAX_ATTACHMENT_BYTES) continue;
      const stored = await storage.putFile({
        orgId: conversation.orgId,
        namespace: `chats/${conversation.id}/generated`,
        originalFilename: generated.originalFilename,
        contentType: generated.contentType,
        body: generated.body,
      });
      const attachment = await svc.createAttachment({
        orgId: conversation.orgId,
        conversationId: conversation.id,
        messageId: message.id,
        provider: stored.provider,
        objectKey: stored.objectKey,
        contentType: stored.contentType,
        byteSize: stored.byteSize,
        sha256: stored.sha256,
        originalFilename: stored.originalFilename,
        createdByAgentId: replyingAgentId,
        createdByUserId: null,
      });
      attachments.push(attachment as ChatAttachment);
    }
    return {
      ...message,
      attachments: [...(message.attachments ?? []), ...attachments],
    } as ChatMessage;
  }

  async function persistPartialAssistantMessage(
    target: ReplyTarget,
    body: string,
    status: "stopped" | "failed",
    replyingAgentId = chatReplyingAgentId(target.conversation),
    structuredPayload: Record<string, unknown> | null = null,
  ) {
    const fallback = status === "stopped" ? CHAT_ASSISTANT_STOPPED_FALLBACK_MESSAGE : CHAT_ASSISTANT_USER_ERROR_MESSAGE;
    const durableBody = body.trim() || (target.transcript.length > 0 ? fallback : "");
    if (!durableBody && status !== "stopped") return null;
    return saveAssistantMessage(target, {
      kind: "message",
      status,
      body: durableBody,
      structuredPayload,
      replyingAgentId,
    });
  }

  async function persistAssistantFailure(target: ReplyTarget, error: unknown, agentId: string | null) {
    const payload = recoverableFailurePayload(error, target.runId);
    const body = userVisiblePartialBodyFromError(error)
      || recoverableFailureBody(payload)
      || CHAT_ASSISTANT_USER_ERROR_MESSAGE;
    return persistPartialAssistantMessage(target, body, "failed", agentId, payload);
  }

  function recoverableFailurePayload(error: unknown, runId: string | null | undefined) {
    if (!(error instanceof ChatAssistantStreamError)) return null;
    const code = error.errorCode ?? "chat_runtime_exception";
    const message = error.userMessage ?? CHAT_ASSISTANT_RECOVERABLE_FAILURE_FALLBACK_MESSAGE;
    const retryable = error.retryable !== false;
    const failure: Record<string, unknown> = {
      recoverable: retryable,
      code,
      message,
      runId: runId ?? null,
    };
    if (!retryable) failure.retryable = false;
    if (error.failurePhase) failure.phase = error.failurePhase;
    if (error.action) failure.action = error.action;
    if (error.providerFailure) failure.providerFailure = error.providerFailure;
    return {
      recoverableFailure: failure,
    };
  }

  function recoverableFailureBody(payload: Record<string, unknown> | null | undefined) {
    const failure = payload?.recoverableFailure;
    if (!failure || typeof failure !== "object" || Array.isArray(failure)) return null;
    const message = (failure as Record<string, unknown>).message;
    return typeof message === "string" && message.trim().length > 0 ? message.trim() : null;
  }

  async function linkChatRunMessages(
    conversation: ChatConversation,
    runId: string | null | undefined,
    messages: ChatMessage[],
  ) {
    if (!runId) return;
    const assistantMessages = messages.filter((message) => message.role === "assistant");
    for (const message of assistantMessages) {
      await chatRunsSvc.linkAssistantMessage(runId, conversation.id, message.id);
    }
  }

  const queueWorkerId = `chat-queue:${process.pid}:${randomUUID()}`;
  const queueLeaseMs = 30_000;
  const queueWorkerConcurrency = 4;
  const queueWorkerEnabled = process.env.NODE_ENV !== "test"
    || process.env.RUDDER_CHAT_QUEUE_WORKER_TEST === "true";
  const runningServerQueueTasks = new Set<Promise<void>>();
  const terminalProjectorId = `chat-terminal:${process.pid}:${randomUUID()}`;
  let terminalProjectionRetryTimer: ChatBackgroundTimer | null = null;
  let terminalProjectionRetryAt = Number.POSITIVE_INFINITY;

  function scheduleTerminalProjectorAt(wakeAt: Date) {
    if (!queueWorkerEnabled || !backgroundRuntime.acceptingWork) return;
    const wakeAtMs = Math.max(Date.now(), wakeAt.getTime());
    if (terminalProjectionRetryTimer && terminalProjectionRetryAt <= wakeAtMs) return;
    if (terminalProjectionRetryTimer) backgroundRuntime.clearTimer(terminalProjectionRetryTimer);
    terminalProjectionRetryAt = wakeAtMs;
    terminalProjectionRetryTimer = backgroundRuntime.setTimeout(() => {
      terminalProjectionRetryTimer = null;
      terminalProjectionRetryAt = Number.POSITIVE_INFINITY;
      wakeTerminalProjector();
    }, Math.max(0, wakeAtMs - Date.now()));
  }

  async function drainTerminalProjections() {
    while (backgroundRuntime.acceptingWork) {
      const claim = await svc.generationProtocol.claimTerminalProjection({
        workerId: terminalProjectorId,
        leaseMs: 30_000,
      });
      if (!claim) {
        const nextWakeAt = await svc.generationProtocol.getNextTerminalProjectionWakeAt();
        if (nextWakeAt) scheduleTerminalProjectorAt(nextWakeAt);
        return;
      }
      // A claim requested before close may resolve after admission shuts. The
      // terminal protocol has no release operation, so this tracked drain must
      // finish that claim while close waits instead of leaking its lease.
      try {
        const finalStatus = typeof claim.payload.finalStatus === "string"
          ? claim.payload.finalStatus
          : null;
        const controlActionKind = typeof claim.payload.controlActionKind === "string"
          ? claim.payload.controlActionKind
          : null;
        const controlDisposition: ChatControlDisposition | undefined = finalStatus === "stopped"
          && controlActionKind !== "steer"
          ? "stopped"
          : finalStatus === "interrupted_unverified"
            && controlActionKind !== "steer"
            ? "interrupted_unverified"
            : finalStatus === "control_lost"
              ? "control_lost"
              : undefined;
        const completed = await svc.generationProtocol.completeTerminalProjection({
          outboxId: claim.id,
          claimToken: claim.claimToken!,
          claimEpoch: claim.claimEpoch,
          controlDisposition,
        });
        if (completed) wakeServerQueue();
      } catch (error) {
        const retryAt = new Date(Date.now() + 1_000);
        const retry = await svc.generationProtocol.retryTerminalProjection({
          outboxId: claim.id,
          claimToken: claim.claimToken!,
          claimEpoch: claim.claimEpoch,
          error: error instanceof Error ? error.message : String(error),
          retryAt,
          maxAttempts: 5,
        }).catch(() => null);
        if (retry?.status === "retry_wait") {
          scheduleTerminalProjectorAt(retry.availableAt ?? retryAt);
        }
      }
    }
  }

  const terminalProjector = backgroundRuntime.createCoalescingTask(
    drainTerminalProjections,
    (error) => logger.warn({ err: error }, "chat terminal projection drain failed"),
  );

  function wakeTerminalProjector() {
    if (!queueWorkerEnabled || !backgroundRuntime.acceptingWork) return;
    if (terminalProjectionRetryTimer) {
      backgroundRuntime.clearTimer(terminalProjectionRetryTimer);
      terminalProjectionRetryTimer = null;
      terminalProjectionRetryAt = Number.POSITIVE_INFINITY;
    }
    terminalProjector.wake();
  }

  function chatControlCoordinator(
    conversation: ChatConversation,
    generationId: string,
    hooks?: { onAttempt: (epoch: number) => void; onReady?: () => Promise<void> },
  ) {
    return createChatRuntimeControlCoordinator(conversation.id, generationId, {
      async onAttemptStarted({ attempt, ...owner }) {
        hooks?.onAttempt(owner.attemptEpoch);
        await svc.beginGenerationControlAttempt({
          orgId: conversation.orgId,
          conversationId: conversation.id,
          ...owner,
          runtimeType: attempt.runtimeType,
        });
      },
      async onHandleRegistered({ handle, ...owner }) {
        await svc.markGenerationControlReady({
          ...owner,
          runtimeType: handle.runtimeType,
          providerThreadId: handle.providerThreadId ?? null,
          providerTurnId: handle.providerTurnId ?? null,
        });
        if (hooks?.onReady) await hooks.onReady();
      },
      async onAttemptLeaseRenewed(owner) {
        await svc.renewGenerationControlLease(owner);
      },
      async onAttemptCompleted(owner) {
        await svc.markGenerationControlAttemptCompleted(owner);
      },
    });
  }

  function projectChatOutput(target: {
    conversation: ChatConversation;
    generationId: string;
    attemptEpoch: number;
    turn: ChatTurnContext;
    messageId: string | null;
    runId: string | null;
    replyingAgentId: string | null;
    previousBody: string;
  }, output: ChatOutput) {
    const { previousBody } = target;
    const body = "delta" in output ? previousBody + output.delta
      : "body" in output ? output.body : previousBody;
    const eventKind = "delta" in output ? "assistant_delta"
      : "entry" in output ? "transcript" : "runtime_output";
    return svc.generationProtocol.appendVisibleEventAndProject({
      orgId: target.conversation.orgId,
      conversationId: target.conversation.id,
      generationId: target.generationId,
      expectedAttemptEpoch: target.attemptEpoch,
      eventKind,
      payload: output,
      ...("entry" in output ? {} : {
        bodyOffset: "delta" in output ? previousBody.length : 0,
        bodyLength: "delta" in output ? output.delta.length : body.length,
      }),
      messageId: target.messageId,
      runId: target.runId,
      bodyHash: hashChatGenerationBody(body),
      body,
      replyingAgentId: target.replyingAgentId,
      ...target.turn,
    });
  }

  type ServerQueueClaim = NonNullable<Awaited<ReturnType<typeof svc.claimNextServerQueuedMessage>>>;
  type BackgroundSource =
    | { kind: "queue"; item: ServerQueueClaim["item"]; acknowledge: () => Promise<void> }
    | { kind: "recovery"; runId: string; ownerToken: string };

  // The queue owns a delivery lease until a control handle is ready. Recovery
  // already owns its run and can start with a durable, partially projected reply.
  function createBackgroundReply(input: {
    conversation: ChatConversation;
    request: Request;
    actor: ActorInfo;
    abortController: AbortController;
    generationId: string | null;
    attemptEpoch: number;
    source: BackgroundSource;
  }) {
    const { conversation, request, actor, abortController, generationId, source } = input;
    const state = {
      assistant: conversation,
      attemptEpoch: input.attemptEpoch,
      runId: source.kind === "recovery" ? source.runId : null,
      messageId: null as string | null,
      partialBody: "",
      transcript: [] as TranscriptEntry[],
      terminalStatus: "failed" as "completed" | "failed" | "stopped" | "aborted",
      terminalReason: null as string | null,
      waitingAgain: false,
    };

    async function onWaitingForNetwork(suspension: AgentRuntimeNetworkSuspension) {
      if (generationId) {
        const marked = await svc.generationProtocol.markWaitingForNetwork({
          orgId: conversation.orgId,
          conversationId: conversation.id,
          generationId,
          expectedAttemptEpoch: state.attemptEpoch,
          suspension: suspension as unknown as Record<string, unknown>,
        });
        if (marked.stopped) {
          state.terminalStatus = "stopped";
          state.terminalReason = "operator_stop";
          if (!abortController.signal.aborted) abortController.abort();
          return;
        }
      }
      state.waitingAgain = true;
    }

    async function stream(userMessage: ChatMessage) {
      const turn = turnContextFromUserMessage(userMessage);
      const assistantInput = await loadAssistantInput(conversation, actor);
      state.assistant = assistantInput.conversation;
      const project = (id: string, output: ChatOutput, replyingAgentId = chatReplyingAgentId(state.assistant)) =>
        projectChatOutput({
          conversation,
          generationId: id,
          attemptEpoch: state.attemptEpoch,
          turn,
          messageId: state.messageId,
          runId: state.runId,
          replyingAgentId,
          previousBody: state.partialBody,
        }, output);
      const streamed = await assistantSvc.streamChatAssistantReply({
        ...assistantInput,
        ...(source.kind === "queue" ? queuedChatRuntimeInvocationSnapshot(source.item) : {
          resumeRunId: source.runId,
          resumeRunOwnerToken: source.ownerToken,
          onWaitingForNetwork,
        }),
        userMessageId: userMessage.id,
        ...turn,
        runContext: { chatGenerationId: generationId },
        stream: false,
        abortSignal: abortController.signal,
        controlCoordinator: generationId ? chatControlCoordinator(conversation, generationId, {
          onAttempt: (epoch) => { state.attemptEpoch = epoch; },
          onReady: source.kind === "queue" ? source.acknowledge : undefined,
        }) : undefined,
        onRunCreated: (runId) => { state.runId = runId; },
        onAssistantDelta: async (delta) => {
          if (abortController.signal.aborted) return;
          const projectedBody = state.partialBody + delta;
          if (source.kind === "recovery" && generationId) {
            state.messageId = (await project(generationId, { delta })).message.id;
          }
          state.partialBody = projectedBody;
        },
        onTranscriptEntry: async (entry) => {
          if (abortController.signal.aborted) return;
          state.transcript.push(entry);
          if (!generationId) return;
          try {
            state.messageId = (await project(generationId, { entry })).message.id;
          } catch (error) {
            if (source.kind !== "queue" || !chatVisibleOutputAdmissionClosed(error)) throw error;
          }
        },
      });
      state.partialBody = streamed.partialBody || state.partialBody;
      if (source.kind === "recovery" && (state.waitingAgain || streamed.outcome === "waiting_for_network")) return;

      const { replyingAgentId } = streamed;
      const stop = async () => {
        state.terminalStatus = "stopped";
        state.terminalReason = "operator_stop";
        const frozen = source.kind === "queue" && generationId
          ? await svc.generationProtocol.getFrozenVisibleProjection({
              orgId: conversation.orgId,
              conversationId: conversation.id,
              generationId,
            }).catch(() => null)
          : null;
        const cutoff = frozen && frozen.generation.acceptedThroughSeq !== null ? frozen.projection : null;
        const stopped = await persistPartialAssistantMessage({
          conversation: state.assistant,
          turn,
          transcript: cutoff?.transcript ?? state.transcript,
          messageId: state.messageId,
          runId: state.runId,
        }, cutoff?.body ?? state.partialBody, "stopped", replyingAgentId);
        if (stopped) {
          await linkChatRunMessages(state.assistant, state.runId, [stopped]);
          await logAssistantMessages(state.assistant, [stopped], replyingAgentId);
        }
      };
      if (abortController.signal.aborted || streamed.outcome === "stopped") return stop();
      if (streamed.outcome === "waiting_for_network") return;

      let completionMessageId: string | null = null;
      if (generationId) {
        try {
          const completion = await project(generationId, {
            resultKind: streamed.reply.kind,
            body: streamed.reply.body,
          }, replyingAgentId);
          completionMessageId = completion.message.id;
        } catch (error) {
          if (source.kind === "queue" && chatVisibleOutputAdmissionClosed(error)) return stop();
          throw error;
        }
      }
      const messages = await persistAssistantReply(request, actor, streamed, {
        conversation: state.assistant,
        turn,
        transcript: state.transcript,
        messageId: completionMessageId,
        runId: state.runId,
      });
      await linkChatRunMessages(state.assistant, state.runId, messages);
      await logAssistantMessages(state.assistant, messages, replyingAgentId);
      state.terminalStatus = "completed";
    }

    async function fail(error: unknown, leaseLost = false) {
      state.terminalStatus = abortController.signal.aborted ? "aborted" : "failed";
      state.terminalReason = leaseLost ? "delivery_lease_lost"
        : error instanceof Error ? error.message
        : source.kind === "queue" ? "queued_continuation_failed" : "network_wait_chat_recovery_failed";
      if (source.kind === "queue") {
        logger.warn(
          { err: error, conversationId: conversation.id, queuedMessageId: source.item.id },
          "server-owned queued chat continuation failed",
        );
      }
      if (leaseLost) return;
      const agentId = chatReplyingAgentId(state.assistant);
      const failed = await persistAssistantFailure({
        conversation: state.assistant,
        turn: null,
        transcript: state.transcript,
        messageId: state.messageId,
        runId: state.runId,
      }, error, agentId).catch(() => null);
      if (failed) {
        await linkChatRunMessages(state.assistant, state.runId, [failed]).catch(() => undefined);
        await logAssistantMessages(state.assistant, [failed], agentId).catch(() => undefined);
      }
    }

    async function recordTerminal() {
      if (state.waitingAgain || !generationId) return;
      const latest = await svc.getLatestGeneration(conversation.id).catch(() => null);
      if (latest?.id !== generationId) return;
      const evidence = await svc.generationProtocol.recordRuntimeTerminal({
        orgId: conversation.orgId,
        conversationId: conversation.id,
        generationId,
        expectedAttemptEpoch: latest.attemptEpoch,
        expectedOwnerToken: latest.controlOwnerToken,
        finalStatus: state.terminalStatus,
        terminalReason: state.terminalReason ?? state.terminalStatus,
      }).catch((error: unknown) => {
        logger.warn({ err: error, generationId }, source.kind === "queue"
          ? "failed to record queued chat terminal evidence"
          : "failed to record recovered Chat terminal evidence");
        return null;
      });
      if (evidence) wakeTerminalProjector();
    }

    return { state, stream, fail, recordTerminal };
  }

  async function runServerQueuedMessage(claim: ServerQueueClaim) {
    const lease = {
      itemId: claim.item.id,
      generationId: claim.generationId,
      leaseToken: claim.leaseToken,
      leaseEpoch: claim.leaseEpoch,
    };
    const conversation = await svc.getById(claim.item.conversationId) as ChatConversation | null;
    if (!conversation) {
      await svc.releaseServerQueuedMessageClaim({
        ...lease,
        reason: "conversation_missing",
      });
      return;
    }

    let request: Request;
    try {
      request = requestForQueuedActor(claim.item.requestActor, conversation.orgId);
    } catch (error) {
      await svc.completeServerQueuedMessageDelivery({
        ...lease,
        status: "failed",
        reason: error instanceof Error ? error.message : "queued_request_actor_invalid",
      });
      return;
    }

    const actor = getActorInfo(request);
    const managedAbort = backgroundRuntime.manageAbortController();
    const abortController = managedAbort.controller;
    const releaseGeneration = claimChatGeneration(
      conversation.id,
      abortController,
      claim.generationId,
    );
    if (!releaseGeneration) {
      managedAbort.release();
      await svc.releaseServerQueuedMessageClaim({
        ...lease,
        reason: "local_generation_owner_busy",
      });
      return;
    }

    let leaseRenewing = false;
    let leaseLost = false;
    let deliveryAcknowledged = false;
    let deliveryAcknowledging = false;
    const renewLease = async () => {
      if (leaseRenewing || leaseLost || deliveryAcknowledged || deliveryAcknowledging) return;
      leaseRenewing = true;
      try {
        const renewed = await svc.renewServerQueuedMessageClaim({
          ...lease,
          leaseMs: queueLeaseMs,
        });
        if (!renewed && !deliveryAcknowledged && !deliveryAcknowledging) {
          leaseLost = true;
          abortController.abort(new Error("Queued chat continuation lost its delivery lease"));
        }
      } finally {
        leaseRenewing = false;
      }
    };
    const leaseTimer = backgroundRuntime.setInterval(() => {
      return renewLease().catch((error) => {
        if (deliveryAcknowledged || deliveryAcknowledging) return;
        leaseLost = true;
        abortController.abort(error);
      });
    }, Math.floor(queueLeaseMs / 3));

    const acknowledge = async () => {
      if (deliveryAcknowledged) return;
      deliveryAcknowledging = true;
      try {
        if (!await svc.acknowledgeServerQueuedMessageDelivery(lease)) {
          throw new Error("Queued chat continuation delivery acknowledgement was not recorded");
        }
        deliveryAcknowledged = true;
        backgroundRuntime.clearTimer(leaseTimer);
      } finally {
        deliveryAcknowledging = false;
      }
    };
    const reply = createBackgroundReply({
      conversation,
      request,
      actor,
      abortController,
      generationId: claim.generationId,
      attemptEpoch: Math.max(1, getActiveChatGeneration(conversation.id)?.attemptEpoch ?? 1),
      source: { kind: "queue", item: claim.item, acknowledge },
    });
    try {
      const userMessage = await svc.getMessage(conversation.id, claim.userMessageId) as ChatMessage | null;
      if (!userMessage) throw new Error("Queued chat continuation user message is missing");
      await reply.stream(userMessage);
    } catch (error) {
      await reply.fail(error, leaseLost);
    } finally {
      backgroundRuntime.clearTimer(leaseTimer);
      if (!leaseLost) await reply.recordTerminal();
      if (!deliveryAcknowledged && !leaseLost) {
        await svc.releaseServerQueuedMessageClaim({
          ...lease,
          reason: "queued_continuation_completion_unconfirmed",
        }).catch(() => null);
      }
      releaseGeneration();
      managedAbort.release();
    }
  }

  /** Resume a Chat generation that the heartbeat coordinator woke from a
   * durable network wait. This path deliberately shares the existing
   * generation/run rows instead of creating a second active Chat run. */
  async function runRecoveredNetworkWaitingChatRun(run: NetworkWaitingRun): Promise<boolean> {
    const context = run.contextSnapshot && typeof run.contextSnapshot === "object"
      && !Array.isArray(run.contextSnapshot)
      ? run.contextSnapshot as Record<string, unknown>
      : {};
    const conversationId = run.chatConversationId
      ?? (typeof context.conversationId === "string" ? context.conversationId : null);
    const generationId = typeof context.chatGenerationId === "string"
      ? context.chatGenerationId
      : null;
    const nonStreamChatRun = context.chatMode === "non_stream";
    const userMessageId = typeof context.userMessageId === "string"
      ? context.userMessageId
      : typeof context.messageId === "string"
        ? context.messageId
        : null;
    const ownerToken = typeof run.executionOwnerToken === "string" ? run.executionOwnerToken : null;
    if (!conversationId || (!generationId && !nonStreamChatRun) || !userMessageId || !ownerToken) {
      logger.error({ runId: run.id }, "network-wait Chat run is missing recovery context");
      return false;
    }

    const conversation = await svc.getById(conversationId) as ChatConversation | null;
    const userMessage = conversation
      ? await svc.getMessage(conversation.id, userMessageId) as ChatMessage | null
      : null;
    if (!conversation || !userMessage) {
      logger.error({ runId: run.id, conversationId, generationId }, "network-wait Chat recovery target is missing");
      return false;
    }

    const abortController = new AbortController();
    const managedAbort = backgroundRuntime.manageAbortController(abortController);
    const releaseGeneration = claimChatGeneration(conversation.id, abortController, generationId);
    if (!releaseGeneration) {
      managedAbort.release();
      return true;
    }

    const request = requestForQueuedActor({
      type: "board",
      source: "local_implicit",
      userId: "local-board",
      isInstanceAdmin: true,
    }, conversation.orgId);
    const reply = createBackgroundReply({
      conversation,
      request,
      actor: getActorInfo(request),
      abortController,
      generationId,
      attemptEpoch: Math.max(1, Number(context.attemptEpoch) || 1),
      source: { kind: "recovery", runId: run.id, ownerToken },
    });
    const { state } = reply;
    const isTerminalGenerationStatus = (status: string) => [
      "stop_requested",
      "stopping",
      "completed",
      "failed",
      "stopped",
      "aborted",
      "interrupted_unverified",
      "control_lost",
    ].includes(status);
    const finishRecoveryWithoutProvider = async (status: string, reason: string | null | undefined) => {
      state.terminalStatus = ["stop_requested", "stopping", "stopped"].includes(status)
        ? "stopped"
        : "failed";
      state.terminalReason = reason ?? (
        state.terminalStatus === "stopped" ? "operator_stop" : "generation_terminal_before_recovery"
      );
      await chatRunsSvc.finalizeRun(run.id, {
        status: "cancelled",
        error: state.terminalReason,
        errorCode: state.terminalStatus === "stopped" ? "chat_run_cancelled" : "chat_generation_already_terminal",
      }).catch((error: unknown) => {
        logger.warn({ err: error, runId: run.id }, "failed to finalize Chat run after recovery race");
      });
      return true;
    };

    try {
      if (generationId) {
        const frozen = await svc.generationProtocol.getFrozenVisibleProjection({
          orgId: conversation.orgId,
          conversationId: conversation.id,
          generationId,
        });
        state.partialBody = frozen.projection.body;
        state.messageId = frozen.projection.assistantMessageId;
        state.transcript = [...frozen.projection.transcript] as TranscriptEntry[];
        state.attemptEpoch = Math.max(1, frozen.generation.attemptEpoch);
        const recoveryFailure = run.networkRecoveryFailure
          ?? (run.networkRecoveryExhausted
            ? {
              errorCode: NETWORK_WAIT_EXHAUSTED_ERROR_CODE,
              error: NETWORK_WAIT_EXHAUSTED_ERROR,
            }
            : null);
        if (isTerminalGenerationStatus(frozen.generation.status)) {
          return finishRecoveryWithoutProvider(frozen.generation.status, frozen.generation.terminalReason);
        }
        if (!recoveryFailure) {
          const resumedGeneration = await svc.generationProtocol.markNetworkResumed({
            orgId: conversation.orgId,
            conversationId: conversation.id,
            generationId,
            expectedAttemptEpoch: state.attemptEpoch,
          });
          if (isTerminalGenerationStatus(resumedGeneration.status)) {
            return finishRecoveryWithoutProvider(resumedGeneration.status, resumedGeneration.terminalReason);
          }
          const latestGeneration = await svc.getLatestGeneration(conversation.id).catch(() => null);
          if (latestGeneration?.id === generationId && isTerminalGenerationStatus(latestGeneration.status)) {
            return finishRecoveryWithoutProvider(latestGeneration.status, latestGeneration.terminalReason);
          }
        }
        if (recoveryFailure) {
          throw new ChatAssistantStreamError(
            recoveryFailure.error,
            state.partialBody,
            [],
            {
              errorCode: recoveryFailure.errorCode,
              userMessage: recoveryFailure.errorCode === NETWORK_WAIT_UNSAFE_ERROR_CODE
                ? "Network recovery could not safely resume this reply. Check connectivity, then retry this reply."
                : "Network recovery retries were exhausted. Check connectivity, then retry this reply.",
              retryable: true,
              failurePhase: "model_generation",
              action: "retry",
            },
          );
        }
      }

      await reply.stream(userMessage);
    } catch (error) {
      await reply.fail(error);
    } finally {
      await reply.recordTerminal();
      chatRunsSvc.releaseOwnedRun(run.id, ownerToken);
      releaseGeneration();
      managedAbort.release();
    }
    return true;
  }

  recoverNetworkWaitingChatRun = runRecoveredNetworkWaitingChatRun;
  registerNetworkWaitingRunHandler?.(runRecoveredNetworkWaitingChatRun);

  async function drainServerQueue() {
    await svc.recoverExpiredServerQueueClaims();
    while (
      backgroundRuntime.acceptingWork
      && runningServerQueueTasks.size < queueWorkerConcurrency
    ) {
      const claim = await svc.claimNextServerQueuedMessage({
        workerId: queueWorkerId,
        leaseMs: queueLeaseMs,
      });
      if (!claim) return;
      if (!backgroundRuntime.acceptingWork) {
        await svc.releaseServerQueuedMessageClaim({
          itemId: claim.item.id,
          generationId: claim.generationId,
          leaseToken: claim.leaseToken,
          leaseEpoch: claim.leaseEpoch,
          reason: "chat_background_runtime_closing",
        });
        return;
      }
      let task!: Promise<void>;
      task = backgroundRuntime.track(runServerQueuedMessage(claim)
        .catch((error) => {
          logger.warn({ err: error, queuedMessageId: claim.item.id }, "server-owned chat continuation crashed");
        })
        .finally(() => {
          runningServerQueueTasks.delete(task);
          wakeServerQueue();
        }));
      runningServerQueueTasks.add(task);
    }
  }

  const serverQueueDrain = backgroundRuntime.createCoalescingTask(
    drainServerQueue,
    (error) => logger.warn({ err: error }, "server-owned chat queue drain failed"),
  );

  function wakeServerQueue() {
    if (!queueWorkerEnabled || !backgroundRuntime.acceptingWork) return;
    serverQueueDrain.wake();
  }

  if (queueWorkerEnabled) {
    const recoverChatControlOwners = () => {
      if (!backgroundRuntime.acceptingWork) return;
      return svc.generationProtocol.recoverStaleControlOwners({})
        .then(() => {
          wakeTerminalProjector();
          wakeServerQueue();
        })
        .catch((error) => logger.warn({ err: error }, "chat control recovery failed"));
    };
    backgroundRuntime.setTimeout(recoverChatControlOwners, 0);
    backgroundRuntime.setInterval(recoverChatControlOwners, 10_000);
  }

  router.get("/orgs/:orgId/chats", async (req, res) => {
    const orgId = req.params.orgId as string;
    assertCompanyAccess(req, orgId);
    const statusParam = typeof req.query.status === "string" ? req.query.status : "active";
    const status =
      statusParam === "resolved" || statusParam === "archived" || statusParam === "all"
        ? statusParam
        : "active";
    const q = typeof req.query.q === "string" ? req.query.q : undefined;
    const projectId = typeof req.query.projectId === "string"
      ? req.query.projectId.trim() || undefined
      : undefined;
    const limit = typeof req.query.limit === "string"
      ? positiveIntegerQuery(req.query.limit, 50, 500)
      : undefined;
    const userId = req.actor.type === "board" ? (req.actor.userId ?? "local-board") : null;
    const conversations = await svc.list(orgId, {
      status,
      q,
      limit,
      ...(projectId ? { projectId } : {}),
    }, userId);
    const visibleConversations = (conversations as ChatConversation[]).filter((conversation) => conversation.messengerVisible !== false);
    res.json(await assistantSvc.enrichConversations(visibleConversations));
  });

  router.post("/orgs/:orgId/chats", validate(createChatConversationSchema), async (req, res) => {
    const draft = await preflightChatDraft(req, res, req.body);
    if (!draft) return;
    if (!draft.availability.available) {
      res.status(503).json({ error: draft.availability.error });
      return;
    }
    const actor = getActorInfo(req);
    const result = await svc.createWithInitialMessage(draft.orgId, {
      title: req.body.title,
      summary: req.body.summary ?? null,
      preferredAgentId: draft.preferredAgentId,
      modelOverride: draft.modelOverride,
      effortOverride: draft.effortOverride,
      issueCreationMode: req.body.issueCreationMode ?? draft.organization.defaultChatIssueCreationMode,
      planMode: req.body.planMode ?? false,
      createdByUserId: actor.actorType === "user" ? actor.actorId : null,
      contextLinks: draft.contextLinks,
      initialMessage: {
        role: actor.actorType === "agent" ? "assistant" : "user",
        kind: "message",
        status: "completed",
        body: req.body.initialMessage.body,
        replyingAgentId: actor.actorType === "agent" ? actor.agentId : null,
      },
      activity: actor,
    });
    if (actor.actorType === "user" && !req.body.title) {
      startChatTitleGeneration(
        result.conversation as ChatConversation,
        result.message,
        { expectedCurrentTitle: result.conversation.title },
      );
    }
    res.status(201).json(await assistantSvc.enrichConversation(result.conversation));
  });

  router.post("/orgs/:orgId/chats/preflight", validate(chatDraftSchema), async (req, res) => {
    const draft = await preflightChatDraft(req, res, req.body);
    if (!draft) return;
    res.json(draft.availability);
  });

  router.get("/chats/:id", async (req, res) => {
    const conversation = await chatForRequest(req, res);
    if (!conversation) return;
    const userId = req.actor.type === "board" ? (req.actor.userId ?? "local-board") : null;
    const refreshed = await svc.getById(conversation.id, userId);
    res.json(await assistantSvc.enrichConversation(refreshed as ChatConversation));
  });

  router.get("/chats/:id/work-manifest", async (req, res) => {
    const conversation = await chatForRequest(req, res);
    if (!conversation) return;
    await workManifestSvc.reconcileConversation(conversation.id);
    res.json(await workManifestSvc.getConversationManifest(conversation.id));
  });

  router.patch("/chats/:id", validate(updateChatConversationSchema), async (req, res) => {
    const existing = await chatForRequest(req, res);
    if (!existing) return;
    if (existing.mutability === "external_bound_chat" && !isTitleOnlyChatUpdate(req.body)) {
      assertChatLocalMutationAllowed(existing);
    }
    await assertSideChatMutationAllowed(req, existing);
    if (req.body.primaryIssueId) {
      const issue = await issuesSvc.getById(req.body.primaryIssueId);
      if (!issue || issue.orgId !== existing.orgId) {
        res.status(422).json({ error: "Primary issue must belong to the same organization" });
        return;
      }
    }
    if (req.body.preferredAgentId === null) {
      res.status(422).json({ error: "Chat requires an available agent" });
      return;
    }
    if (req.body.preferredAgentId) {
      const agent = await agentsSvc.getById(req.body.preferredAgentId);
      if (!agent || agent.orgId !== existing.orgId || agent.status === "terminated") {
        res.status(422).json({ error: "Preferred agent must be available in the same organization" });
        return;
      }
    }
    if (req.body.routedAgentId) {
      const agent = await agentsSvc.getById(req.body.routedAgentId);
      if (!agent || agent.orgId !== existing.orgId) {
        res.status(422).json({ error: "Routed agent must belong to the same organization" });
        return;
      }
    }
    const {
      patch: conversationPatch,
      updatesAgentRuntimeInvariant,
    } = prepareChatConversationPatch(req.body, existing.preferredAgentId);
    const updated = updatesAgentRuntimeInvariant
      ? await svc.updateAgentModelInvariant({
        id: existing.id,
        patch: conversationPatch,
        expectedPreferredAgentId: existing.preferredAgentId,
      })
      : await svc.update(existing.id, conversationPatch);
    const actor = getActorInfo(req);
    await logChatActivity(existing, actor, "chat.updated", conversationPatch);
    res.json(updated ? await assistantSvc.enrichConversation(updated as ChatConversation) : null);
  });

  router.post("/chats/:id/title/regenerate", async (req, res) => {
    assertBoard(req);
    const existing = await chatForRequest(req, res);
    if (!existing) return;
    await assertSideChatMutationAllowed(req, existing);
    const messages = await svc.listRecentUserMessages(existing.id, 5);
    const prompt = buildChatTitlePromptFromMessages(messages as ChatMessage[]);
    if (!prompt) {
      throw unprocessable("No chat messages available to generate a title");
    }

    const title = await generateChatTitle(existing.orgId, prompt);
    if (!title) {
      throw unprocessable("Fast Intelligence did not return a usable chat title");
    }

    const updated = await svc.update(existing.id, { title });
    const actor = getActorInfo(req);
    await logChatActivity(existing, actor, "chat.title_regenerated", {
      previousTitle: existing.title,
      title,
    });

    res.json(updated ? await assistantSvc.enrichConversation(updated as ChatConversation) : null);
  });

  router.post("/chats/:id/fork", validate(forkChatConversationSchema), async (req, res) => {
    assertBoard(req);
    const existing = await chatForRequest(req, res);
    if (!existing) return;
    const sourceMessageId = req.body.sourceMessageId ?? null;
    if (!sourceMessageId && hasActiveChatGeneration(existing.id)) {
      throw conflict("Cannot fork a chat while a reply is in progress");
    }

    const actor = getActorInfo(req);
    const userId = boardUserId(req);
    const forked = await svc.forkConversation({
      sourceConversationId: existing.id,
      orgId: existing.orgId,
      userId,
      sourceMessageId,
      title: req.body.title,
      createdByUserId: actor.actorType === "user" ? actor.actorId : null,
    });

    await logChatActivity({ orgId: existing.orgId, id: forked?.id ?? "unknown" }, actor, "chat.forked", {
      sourceConversationId: existing.id,
      sourceMessageId,
      forkRootConversationId: forked?.forkRootConversationId ?? existing.id,
    });

    res.status(201).json(await assistantSvc.enrichConversation(forked as ChatConversation));
  });

  router.post("/chats/:id/side-chats", validate(createSideChatSchema), async (req, res) => {
    assertBoard(req);
    const existing = await chatForRequest(req, res);
    if (!existing) return;
    const preferredAgentId = req.body.preferredAgentId ?? existing.preferredAgentId;
    if (!preferredAgentId) {
      res.status(422).json({ error: "Side Chat requires an available agent" });
      return;
    }
    const preferredAgent = await agentsSvc.getById(preferredAgentId);
    if (
      !preferredAgent
      || preferredAgent.orgId !== existing.orgId
      || preferredAgent.status === "terminated"
    ) {
      res.status(422).json({ error: "Preferred agent must be available in the same organization" });
      return;
    }
    const availability = await assistantSvc.getDraftChatAssistantAvailability({
      orgId: existing.orgId,
      preferredAgentId,
      modelOverride: null,
      effortOverride: null,
      contextLinks: existing.contextLinks as ChatContextLink[],
      planMode: existing.planMode,
    });
    if (!availability.available) {
      res.status(503).json({ error: availability.error });
      return;
    }
    const userId = boardUserId(req);
    const sideChat = await sideChats.create({
      sourceConversationId: existing.id,
      sourceMessageId: req.body.sourceMessageId,
      clientMutationId: req.body.clientMutationId,
      orgId: existing.orgId,
      userId,
      preferredAgentId,
    });
    const actor = getActorInfo(req);
    await logActivity(db, {
      orgId: existing.orgId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      agentId: actor.agentId,
      runId: actor.runId,
      action: "chat.side_chat_created",
      entityType: "chat",
      entityId: sideChat.id,
      idempotencyKey: `chat.side_chat_created:${sideChat.id}`,
      details: {
        sourceConversationId: existing.id,
        sourceMessageId: req.body.sourceMessageId,
      },
    });
    res.status(201).json(await assistantSvc.enrichConversation(sideChat));
  });

  async function removeUnreferencedAttachments(
    conversationId: string,
    attachments: Awaited<ReturnType<typeof svc.listAttachmentsForConversation>>,
    warning: string,
  ) {
    for (const attachment of attachments) {
      try {
        if (!await svc.assetHasAttachments(attachment.assetId)) {
          await storage.deleteObject(attachment.orgId, attachment.objectKey);
        }
      } catch (err) {
        logger.warn({ err, conversationId, attachmentId: attachment.id }, warning);
      }
    }
  }

  router.delete("/chats/:id/side-chat", async (req, res) => {
    assertBoard(req);
    const existing = await assertConversationAccess(req, req.params.id as string);
    if (!existing || existing.conversationKind !== "side_chat") {
      res.status(404).json({ error: "Side Chat not found" });
      return;
    }
    if (existing.sideChatState === "kept" || existing.messengerVisible) {
      throw conflict("A kept Side Chat is a normal Messenger chat");
    }
    if (hasActiveChatGeneration(existing.id)) {
      cancelAndReleaseActiveChatGeneration(existing.id);
    }
    const attachments = await svc.listAttachmentsForConversation(existing.id);
    const userId = boardUserId(req);
    const destroyed = await sideChats.destroy({
      conversationId: req.params.id as string,
      userId,
    });
    await removeUnreferencedAttachments(existing.id, attachments, "failed to delete Side Chat attachment object");
    const actor = getActorInfo(req);
    await logChatActivity(existing, actor, "chat.side_chat_destroyed", {
      sourceConversationId: existing.forkedFromConversationId,
      sourceMessageId: existing.forkedFromMessageId,
    });
    res.json(destroyed);
  });

  router.post("/chats/:id/side-chat/keep", async (req, res) => {
    assertBoard(req);
    const existing = await assertConversationAccess(req, req.params.id as string);
    if (!existing || existing.conversationKind !== "side_chat") {
      res.status(404).json({ error: "Side Chat not found" });
      return;
    }
    const userId = boardUserId(req);
    const sideChat = await sideChats.keepInMessenger({
      conversationId: req.params.id as string,
      userId,
    });
    const actor = getActorInfo(req);
    await logChatActivity(sideChat, actor, "chat.side_chat_kept", {
      sourceConversationId: sideChat.forkedFromConversationId,
      sourceMessageId: sideChat.forkedFromMessageId,
    });
    res.json(await assistantSvc.enrichConversation(sideChat));
  });

  router.delete("/chats/:id", async (req, res) => {
    assertBoard(req);
    const existing = await chatForRequest(req, res);
    if (!existing) return;
    assertChatLocalMutationAllowed(existing);
    if (
      existing.conversationKind === "side_chat"
      && (!existing.messengerVisible || existing.sideChatState !== "kept")
    ) {
      throw conflict("Close the Side Chat tab to destroy this temporary chat");
    }
    if (hasActiveChatGeneration(existing.id)) {
      if (req.query.cancelActive === "true") {
        cancelAndReleaseActiveChatGeneration(existing.id);
      } else {
        throw conflict("Cannot delete a chat while a reply is in progress");
      }
    }
    const attachments = await svc.listAttachmentsForConversation(existing.id);
    const deleted = await svc.remove(existing.id);
    if (!deleted) {
      res.status(404).json({ error: "Chat conversation not found" });
      return;
    }

    await removeUnreferencedAttachments(
      existing.id,
      attachments,
      "failed to delete chat attachment object during chat delete",
    );

    const actor = getActorInfo(req);
    await logChatActivity(existing, actor, "chat.deleted", {
      title: existing.title,
    });

    res.json(deleted);
  });

  router.get("/chats/:id/queue", async (req, res) => {
    const conversation = await chatForRequest(req, res);
    if (!conversation) return;
    const active = getActiveChatGeneration(conversation.id);
    const snapshot = active
      ? await svc.getQueueSnapshot(conversation.id, active.generationId)
      : await svc.getQueueSnapshot(conversation.id);
    res.json(snapshot);
  });

  function queuedFileOwner(req: Request) {
    return {
      createdByAgentId: req.actor.type === "agent" ? req.actor.agentId ?? null : null,
      createdByUserId: req.actor.type === "board" ? req.actor.userId ?? null : null,
    };
  }

  async function readQueueRequest(req: Request, res: Response, mode: "create" | "update") {
    const conversation = await chatForRequest(req, res, "write");
    if (!conversation) return;
    const multipart = isMultipartRequest(req);
    if (multipart) await runFileUpload(req, res, "queue");
    const files = multipart ? uploadedMessageFiles(req) : [];
    const fileValidationError = validateUploadedMessageFiles(files);
    if (fileValidationError) {
      res.status(400).json({ error: fileValidationError });
      return;
    }
    const requestBody = multipart
      ? parseQueuedMultipartBody(req.body, mode)
      : req.body;
    const inlineAnnotationsProvided = Boolean(
      requestBody
      && typeof requestBody === "object"
      && "payload" in requestBody
      && requestBody.payload
      && typeof requestBody.payload === "object"
      && Object.hasOwn(requestBody.payload, "inlineAnnotations"),
    );
    if ((inlineAnnotationsProvided || files.length > 0) && req.actor.type !== "board") {
      assertBoard(req);
    }
    return { conversation, files, requestBody, inlineAnnotationsProvided };
  }

  router.post("/chats/:id/queue", async (req, res) => {
    const request = await readQueueRequest(req, res, "create");
    if (!request) return;
    const { conversation, files, requestBody } = request;
    const parsed = createChatQueuedMessageSchema.safeParse(requestBody);
    if (!parsed.success) {
      res.status(400).json({
        error: "Invalid queued message request",
        details: parsed.error.issues,
      });
      return;
    }
    if (files.length === 0) {
      const replay = await svc.getQueuedMessageReplay({
        conversationId: conversation.id,
        clientMutationId: parsed.data.clientMutationId,
        payload: parsed.data.payload,
      });
      if (replay) {
        res.status(201).json(replay);
        return;
      }
    }
    const preparedAnnotations = await inlineAnnotations.prepare({
      orgId: conversation.orgId,
      conversationId: conversation.id,
      annotations: parsed.data.payload.inlineAnnotations,
      uploadedFileCount: files.length,
    });
    const messageRuntimeProvided = Object.hasOwn(parsed.data.payload, "model")
      || Object.hasOwn(parsed.data.payload, "effort");
    const runtime = await conversationRuntime(
      conversation,
      messageRuntimeProvided
        ? {
            modelOverride: parsed.data.payload.model ?? null,
            effortOverride: parsed.data.payload.effort ?? null,
          }
        : undefined,
    );
    if (messageRuntimeProvided && !runtime.available) {
      throw unprocessable(runtime.error ?? "Chat runtime is unavailable");
    }
    const runtimeSnapshot = chatRuntimeSnapshot(runtime);
    const storedFiles = await storeUserMessageFiles(conversation, files, "chat-queue-annotations");
    const requestActor = queueRequestActor(req);
    const idempotencyPayload = { ...parsed.data.payload, inlineAnnotations: preparedAnnotations.annotations };
    let result;
    try {
      result = await svc.createQueuedMessageWithStagedAttachments({
        orgId: conversation.orgId,
        conversationId: conversation.id,
        clientMutationId: parsed.data.clientMutationId,
        runtimeSnapshotVersion: 1,
        expectedGenerationId:
          parsed.data.expectedGenerationId
          ?? getActiveChatGeneration(conversation.id)?.generationId
          ?? null,
        payload: { ...idempotencyPayload, ...runtimeSnapshot },
        idempotencyPayload,
        requestActor,
        stagedAttachments: storedFiles.map((attachment) => ({ ...attachment, ...queuedFileOwner(req) })),
        attachmentFileIndexesByAnnotationId:
          preparedAnnotations.attachmentFileIndexesByAnnotationId,
      });
    } catch (error) {
      await cleanupUncommittedQueuedAnnotationFiles(
        conversation.orgId,
        parsed.data.clientMutationId,
        storedFiles,
      );
      throw error;
    }
    await cleanupUncommittedQueuedAnnotationFiles(
      conversation.orgId,
      parsed.data.clientMutationId,
      result.cleanupAttachments,
    );
    const item = result.item;
    const actor = getActorInfo(req);
    await logChatActivity(conversation, actor, "chat.queue.created", {
      queuedMessageId: item.id,
      position: item.position,
      annotationCount: item.annotationCount ?? 0,
      annotationSourceMessageIds: [
        ...new Set(
          (item.payload.inlineAnnotations ?? []).map((annotation) => annotation.sourceMessageId),
        ),
      ],
    });
    wakeServerQueue();
    res.status(201).json(item);
  });

  router.post("/chats/:id/queue/next/claim", async (req, res) => {
    const conversation = await chatForRequest(req, res, "write");
    if (!conversation) return;
    if (hasActiveChatGeneration(conversation.id)) {
      throw conflict("Cannot dequeue the next message while a reply is in progress");
    }
    const latestGeneration = await svc.getLatestGeneration(conversation.id);
    if (
      latestGeneration
      && latestGeneration.status !== "completed"
      && !(
        latestGeneration.status === "stopped"
        && latestGeneration.terminalReason === "operator_stop"
      )
    ) {
      throw conflict("Queue remains parked after a failed or unverified reply");
    }
    const item = await svc.claimNextQueuedMessage(conversation.id);
    if (item) {
      const actor = getActorInfo(req);
      await logChatActivity(conversation, actor, "chat.queue.claimed", {
        queuedMessageId: item.id,
        position: item.position,
      });
    }
    res.json({ item });
  });

  router.post("/chats/:id/queue/:itemId/release-claim", async (req, res) => {
    const conversation = await chatForRequest(req, res, "write");
    if (!conversation) return;
    const item = await svc.releaseQueuedMessageClaim({
      conversationId: conversation.id,
      itemId: req.params.itemId as string,
      reason: "delivery_failed",
    });
    res.json({ item });
  });

  router.patch("/chats/:id/queue/:itemId", async (req, res) => {
    const request = await readQueueRequest(req, res, "update");
    if (!request) return;
    const { conversation, files, requestBody, inlineAnnotationsProvided } = request;
    const parsed = updateChatQueuedMessageSchema.safeParse(requestBody);
    if (!parsed.success) {
      res.status(400).json({
        error: "Invalid queued message update",
        details: parsed.error.issues,
      });
      return;
    }
    const preparedAnnotations = inlineAnnotationsProvided
      ? await inlineAnnotations.prepare({
        orgId: conversation.orgId,
        conversationId: conversation.id,
        annotations: parsed.data.payload.inlineAnnotations ?? [],
        uploadedFileCount: files.length,
      })
      : null;
    const storedFiles = await storeUserMessageFiles(conversation, files, "chat-queue-annotations");
    let result;
    try {
      result = await svc.updateQueuedMessageWithStagedAttachments({
        orgId: conversation.orgId,
        conversationId: conversation.id,
        itemId: req.params.itemId as string,
        version: parsed.data.version,
        payload: {
          ...parsed.data.payload,
          ...(inlineAnnotationsProvided
            ? { inlineAnnotations: preparedAnnotations?.annotations ?? [] }
            : {}),
        },
        stagedAttachments: storedFiles.map((attachment) => ({ ...attachment, ...queuedFileOwner(req) })),
        attachmentFileIndexesByAnnotationId:
          preparedAnnotations?.attachmentFileIndexesByAnnotationId ?? new Map(),
      });
    } catch (error) {
      await cleanupUncommittedQueuedAnnotationFiles(
        conversation.orgId,
        req.params.itemId as string,
        storedFiles,
      );
      throw error;
    }
    await cleanupCommittedQueuedAnnotationAssets(
      conversation.orgId,
      result.item.id,
      result.cleanupAttachments,
    );
    res.json(result.item);
  });

  router.delete("/chats/:id/queue/:itemId", async (req, res) => {
    const conversation = await chatForRequest(req, res, "write");
    if (!conversation) return;
    const parsed = cancelChatQueuedMessageSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({ error: "Invalid queued message cancel request", details: parsed.error.issues });
      return;
    }
    const result = await svc.cancelQueuedMessageWithStagedAttachments({
      orgId: conversation.orgId,
      conversationId: conversation.id,
      itemId: req.params.itemId as string,
      version: parsed.data.version ?? null,
    });
    await cleanupCommittedQueuedAnnotationAssets(
      conversation.orgId,
      result.item.id,
      result.cleanupAttachments,
    );
    res.json(result.item);
  });

  router.post("/chats/:id/queue/:itemId/steer", validate(steerChatQueuedMessageSchema), async (req, res) => {
    const conversation = await chatForRequest(req, res, "write");
    if (!conversation) return;
    const active = getActiveChatGeneration(conversation.id);
    const requestActor = queueRequestActor(req);
    const activityActor = getActorInfo(req);
    const controlActionId = req.body.controlActionId ?? randomUUID();
    const expectedGenerationId = req.body.expectedActiveGenerationId
      ?? active?.generationId
      ?? null;
    if (!expectedGenerationId) {
      const scheduled = await steerMessages.scheduleContinuation({
        orgId: conversation.orgId,
        conversationId: conversation.id,
        itemId: req.params.itemId as string,
        controlActionId,
        requestActor,
        actor: activityActor,
      });
      wakeServerQueue();
      res.json({
        item: scheduled.item,
        result: "scheduled_next" as const,
        disposition: "continuation_pending" as const,
        controlActionId: scheduled.action.id,
        activeGenerationId: scheduled.action.expectedGenerationId ?? null,
        queueVersion: scheduled.item.version,
        transcriptEventId: null,
      });
      return;
    }
    const queueSnapshot = await svc.getQueueSnapshot(conversation.id, expectedGenerationId);
    const expectedAttemptEpoch = req.body.expectedAttemptEpoch
      ?? queueSnapshot.activeAttemptEpoch
      ?? active?.attemptEpoch
      ?? 0;
    const expectedControlVersion = req.body.expectedControlVersion
      ?? queueSnapshot.activeControlVersion
      ?? 0;
    const startedControl = await steerMessages.beginControlAction({
      orgId: conversation.orgId,
      conversationId: conversation.id,
      itemId: req.params.itemId as string,
      controlActionId,
      expectedGenerationId,
      expectedAttemptEpoch,
      expectedControlVersion,
      requestActor,
      actor: activityActor,
    });
    const started = startedControl;
    const durableControlActionId = started.action.id;
    const durableGenerationId = started.action.expectedGenerationId ?? expectedGenerationId;
    const durableAttemptEpoch = started.action.expectedAttemptEpoch ?? expectedAttemptEpoch;

    const responseForDurableDisposition = (
      item: typeof started.item,
      disposition: typeof started.action.localDisposition,
    ) => ({
      item,
      result: disposition === "accepted_current"
        ? "delivered_current" as const
        : disposition === "acceptance_unknown"
          ? "acceptance_unknown" as const
          : disposition === "continuation_pending"
            ? "scheduled_next" as const
            : disposition === "failed_actionable"
              ? "failed_actionable" as const
              : "pending" as const,
      disposition,
      controlActionId: durableControlActionId,
      activeGenerationId: durableGenerationId,
      queueVersion: item.version,
      transcriptEventId: null,
    });

    if (started.action.localDisposition === "continuation_pending"
      || (started.idempotent && started.action.localDisposition !== "pending")) {
      if (started.action.localDisposition === "continuation_pending") wakeServerQueue();
      res.json(responseForDurableDisposition(started.item, started.action.localDisposition));
      return;
    }
    type DeniedProviderSend = Extract<
      NonNullable<Awaited<ReturnType<typeof svc.claimSteerProviderSend>>>,
      { sendDenied: true }
    >;
    const providerSendState: { denied: DeniedProviderSend | null } = { denied: null };
    const nativeSteerMessageId = started.item.continuationMessageId
      ?? started.item.sourceMessageId;
    const nativeSteerMessage = nativeSteerMessageId
      ? await svc.getMessage(conversation.id, nativeSteerMessageId)
      : null;
    if (
      (started.item.payload.inlineAnnotations?.length ?? 0) > 0
      && !nativeSteerMessage
    ) {
      throw conflict("Materialized Steer annotation message could not be loaded");
    }
    const nativeSteerRuntimeType = (
      started.generation?.controlRuntimeType
      ?? getActiveChatGeneration(conversation.id)?.runtimeType
      ?? active?.runtimeType
      ?? null
    ) as AgentRuntimeType | null;
    const preparedSteerAttachments = nativeSteerMessage && nativeSteerRuntimeType
      ? await prepareChatAttachmentReferences({
          runtimeType: nativeSteerRuntimeType,
          messages: [nativeSteerMessage],
          storage,
          runId: durableControlActionId,
        })
      : {
          references: new Map(),
          media: [],
          cleanup: async () => undefined,
        };
    const nativeSteerFeedback = nativeSteerMessage
      ? buildChatNativeSteerFeedback({
          message: nativeSteerMessage,
          clientMessageId: started.action.providerClientMessageId ?? durableControlActionId,
          attachmentReferences: preparedSteerAttachments.references,
          media: preparedSteerAttachments.media,
        })
      : {
          text: started.item.payload.body,
          clientMessageId: started.action.providerClientMessageId ?? durableControlActionId,
        };
    let runtimeResult: Awaited<ReturnType<typeof steerActiveChatGeneration>>;
    try {
      runtimeResult = await steerActiveChatGeneration({
        conversationId: conversation.id,
        expectedGenerationId: durableGenerationId,
        expectedAttemptEpoch: durableAttemptEpoch,
        feedback: nativeSteerFeedback,
        claimProviderSend: async () => {
          const sendClaim = await svc.claimSteerProviderSend({
            orgId: conversation.orgId,
            controlActionId: durableControlActionId,
          });
          if (!sendClaim) return null;
          if ("sendDenied" in sendClaim) {
            providerSendState.denied = sendClaim;
            return {
              sendDenied: true as const,
              reason: "generation_fence_changed" as const,
            };
          }
          try {
            await svc.appendGenerationEvent({
              orgId: conversation.orgId,
              generationId: durableGenerationId,
              attemptEpoch: durableAttemptEpoch,
              eventKind: "steer_requested",
              payload: { controlActionId: durableControlActionId, queueItemId: started.item.id },
              controlActionId: durableControlActionId,
              queueItemId: started.item.id,
            });
          } catch (error) {
            await svc.releaseSteerProviderSendClaim({
              orgId: conversation.orgId,
              controlActionId: durableControlActionId,
              reason: "steer_requested_event_failed",
            }).catch(() => null);
            throw error;
          }
          return {
            clientMessageId: sendClaim.providerClientMessageId ?? durableControlActionId,
            release: async () => {
              const released = await svc.releaseSteerProviderSendClaim({
                orgId: conversation.orgId,
                controlActionId: durableControlActionId,
                reason: "runtime_owner_changed_before_provider_send",
              });
              if (!released) {
                throw new Error("Steer provider send claim could not be safely released before send");
              }
            },
          };
        },
      });
    } finally {
      await preparedSteerAttachments.cleanup().catch(() => undefined);
    }

    if (runtimeResult.status === "provider_send_in_flight") {
      res.json(responseForDurableDisposition(started.item, started.action.localDisposition));
      return;
    }

    const deniedProviderSend = providerSendState.denied;
    if (deniedProviderSend) {
      if (deniedProviderSend.reason === "stop_cutoff_won_before_provider_send") {
        await interruptActiveChatGeneration(conversation.id, "steer_fallback");
      }
      wakeServerQueue();
      res.json(responseForDurableDisposition(
        deniedProviderSend.item,
        deniedProviderSend.action.localDisposition,
      ));
      return;
    }

    const steerTarget = {
      orgId: conversation.orgId,
      conversationId: conversation.id,
      itemId: started.item.id,
      controlActionId: durableControlActionId,
    };
    let resolution: Awaited<ReturnType<typeof svc.resolveSteerControlAction>>;
    if (runtimeResult.status === "delivered_current") {
      resolution = await svc.resolveSteerControlAction({
        ...steerTarget,
        status: "accepted_current",
        disposition: "accepted_current",
        providerDisposition: "acknowledged",
        providerThreadId: runtimeResult.providerThreadId,
        providerTurnId: runtimeResult.providerTurnId,
        providerEvidence: {
          receipt: "same_turn",
          attemptEpoch: runtimeResult.attemptEpoch,
          ownerChangedAfterSend: runtimeResult.ownerChangedAfterSend === true,
        },
      });
      await svc.appendGenerationEvent({
        orgId: conversation.orgId,
        generationId: durableGenerationId,
        attemptEpoch: runtimeResult.attemptEpoch,
        eventKind: "steer_acknowledged",
        payload: {
          controlActionId: durableControlActionId,
          providerThreadId: runtimeResult.providerThreadId,
          providerTurnId: runtimeResult.providerTurnId,
        },
        controlActionId: durableControlActionId,
        queueItemId: started.item.id,
      });
    } else if (runtimeResult.status === "acceptance_unknown") {
      resolution = await svc.resolveSteerControlAction({
        ...steerTarget,
        status: "acceptance_unknown",
        disposition: "acceptance_unknown",
        providerDisposition: "connection_lost",
        reason: runtimeResult.reason,
        providerEvidence: {
          attemptEpoch: runtimeResult.attemptEpoch,
          ownerChangedAfterSend: runtimeResult.ownerChangedAfterSend === true,
        },
      });
    } else if (runtimeResult.status === "continuation_required") {
      const cutoff = await svc.generationProtocol.beginSteerFallbackCutoff({
        orgId: conversation.orgId,
        conversationId: conversation.id,
        generationId: durableGenerationId,
        expectedAttemptEpoch: durableAttemptEpoch,
        controlActionId: durableControlActionId,
        queueItemId: started.item.id,
        requestedRenderSeq: req.body.lastCommittedRenderSeq,
        requestedBodyHash: req.body.renderedBodyHash,
      });
      const completionCommitted = cutoff.outcome === "completion_committed";
      const interrupt = completionCommitted
        ? null
        : interruptActiveChatGeneration(conversation.id, "steer_fallback");
      const interruptDisposition = interrupt ? await interrupt : "unverified" as const;
      resolution = await svc.resolveSteerControlAction({
        ...steerTarget,
        status: "continuation_pending",
        disposition: "continuation_pending",
        providerDisposition: "not_sent",
        providerEvidence: {
          ...(cutoff.action.providerEvidence ?? {}),
          ...(completionCommitted
            ? { completionDisposition: "committed" }
            : {
              interruptDisposition,
              acceptedThroughSeq: cutoff.action.acceptedThroughSeq,
              frozenBodyHash: cutoff.action.frozenBodyHash,
            }),
        },
        reason: completionCommitted
          ? "target_generation_completion_committed"
          : interrupt
            ? "runtime_requires_continuation"
            : "runtime_owner_missing_during_steer_fallback",
      });
      if (!completionCommitted && !interrupt) {
        await svc.generationProtocol.recordRuntimeTerminal({
          orgId: conversation.orgId,
          conversationId: conversation.id,
          generationId: durableGenerationId,
          expectedAttemptEpoch: durableAttemptEpoch,
          finalStatus: "interrupted_unverified",
          terminalReason: "steer_fallback_runtime_owner_missing",
          controlActionId: durableControlActionId,
          payload: { interruptDisposition },
        });
        wakeTerminalProjector();
      }
      wakeServerQueue();
    } else {
      resolution = await svc.resolveSteerControlAction({
        ...steerTarget,
        status: "continuation_pending",
        disposition: "continuation_pending",
        providerDisposition: "not_sent",
        reason: "stale_generation",
      });
      await svc.appendGenerationEvent({
        orgId: conversation.orgId,
        generationId: durableGenerationId,
        attemptEpoch: durableAttemptEpoch,
        eventKind: "continuation_scheduled",
        payload: { controlActionId: durableControlActionId, reason: "stale_generation" },
        controlActionId: durableControlActionId,
        queueItemId: started.item.id,
      });
      wakeServerQueue();
    }
    res.json(responseForDurableDisposition(resolution.item, resolution.action.localDisposition));
  });
  registerChatMessageQueryRoutes({ router, svc, assertConversationAccess, rustFoundationBridge });

  router.post(
    "/chats/:id/messages",
    (req, res, next) => {
      res.locals.inlineAnnotationsProvided = Object.hasOwn(
        req.body ?? {},
        "inlineAnnotations",
      );
      next();
    },
    validate(addChatMessageSchema),
    async (req, res) => {
      const conversation = await chatForRequest(req, res);
      if (!conversation) return;

      const actor = getActorInfo(req);
      assertChatLocalMutationAllowed(conversation);
      await assertSideChatMutationAllowed(req, conversation);
      if (actor.actorType === "agent") {
        await assertNodeChatGenerationAllowed(conversation.id);
        if (!req.body.body.trim()) {
          res.status(422).json({ error: "Agent-authored chat messages require a nonempty body" });
          return;
        }
        if (res.locals.inlineAnnotationsProvided === true) {
          res.status(422).json({ error: "Agent-authored chat messages cannot include response annotations" });
          return;
        }
        if (req.body.editUserMessageId) {
          res.status(422).json({ error: "Agent-authored chat messages cannot edit operator messages" });
          return;
        }
        const message = await addAgentAuthoredMessage(conversation, req.body.body, actor);
        res.status(201).json({ messages: [message] });
        return;
      }

      const inlineAnnotationsProvided = res.locals.inlineAnnotationsProvided === true;
      const clientMutationFingerprint = req.body.clientMutationId
        ? chatMessageMutationFingerprint({
            body: req.body.body,
            editUserMessageId: req.body.editUserMessageId ?? null,
            inlineAnnotationsProvided,
            inlineAnnotations: req.body.inlineAnnotations,
            modelOverride: req.body.modelOverride ?? null,
            effortOverride: req.body.effortOverride ?? null,
            files: [],
          })
        : null;
      const replayedUserMessage = await replayChatMessageMutation(svc.getUserMessageMutationByClientMutationId, {
        orgId: conversation.orgId,
        conversationId: conversation.id,
        clientMutationId: req.body.clientMutationId,
        body: req.body.body,
        fingerprint: clientMutationFingerprint,
      });
      if (replayedUserMessage) {
        res.status(200).json({ messages: [replayedUserMessage] });
        return;
      }

      await assertNodeChatGenerationAllowed(conversation.id);

      const preparedAnnotations = inlineAnnotationsProvided
        ? await inlineAnnotations.prepare({
          orgId: conversation.orgId,
          conversationId: conversation.id,
          annotations: req.body.inlineAnnotations ?? [],
          uploadedFileCount: 0,
          editUserMessageId: req.body.editUserMessageId ?? null,
        })
        : null;
      const assistantAvailability = await assistantSvc.getChatAssistantAvailability(conversation);
      if (!assistantAvailability.available) {
        res.status(503).json({ error: assistantAvailability.error });
        return;
      }

      const releaseGeneration = claimChatGeneration(conversation.id, null, null);
      if (!releaseGeneration) {
        if (req.body.editUserMessageId) {
          res.status(409).json({ error: "Stop the current response before editing this message" });
          return;
        }
        const item = await svc.createQueuedMessage({
          orgId: conversation.orgId,
          conversationId: conversation.id,
          clientMutationId: req.body.clientMutationId ?? `message:${randomUUID()}`,
          mutationFingerprint: clientMutationFingerprint ?? undefined,
          runtimeSnapshotVersion: 1,
          expectedGenerationId: getActiveChatGeneration(conversation.id)?.generationId ?? null,
          requestActor: queueRequestActor(req),
          payload: {
            body: req.body.body,
            attachmentIds: [],
            ...(inlineAnnotationsProvided
              ? { inlineAnnotations: preparedAnnotations?.annotations ?? [] }
              : {}),
            skillRefs: [],
            projectId: null,
            accessMode: null,
            ...chatRuntimeSnapshot(assistantAvailability),
            metadata: {
              source: "messages_endpoint_during_active_generation",
            },
          },
        });
        wakeServerQueue();
        res.status(202).json({ queued: item });
        return;
      }

      try {
        const persistence = await addUserMessage(
          conversation,
          req.body.body,
          actor,
          req.body.editUserMessageId ?? null,
          {
            provided: inlineAnnotationsProvided,
            prepared: preparedAnnotations,
            clientMutationId: req.body.clientMutationId ?? null,
            clientMutationFingerprint,
          },
        );
        const userMessage = persistence.message;
        if (!persistence.accepted) {
          res.status(200).json({ messages: [userMessage] });
          return;
        }
        await touchSideChat(req, conversation);
        if (!req.body.editUserMessageId) {
          startChatTitleGeneration(conversation, userMessage);
        }
        const turn = turnContextFromUserMessage(userMessage);
        const assistantInput = await loadAssistantInput(conversation, actor);
        const target = {
          conversation: assistantInput.conversation,
          turn,
          transcript: [] as TranscriptEntry[],
          runId: null as string | null,
          persistTranscript: true,
        };
        let messages: ChatMessage[];
        try {
          const streamed = await assistantSvc.streamChatAssistantReply({
            ...assistantInput,
            ...chatRuntimeInvocationSnapshot(assistantAvailability),
            userMessageId: userMessage.id,
            ...turn,
            runContext: { chatMode: "non_stream" },
            stream: false,
            onRunCreated: (runId) => { target.runId = runId; },
            onTranscriptEntry: async (entry) => { target.transcript.push(entry); },
          });
          if (streamed.outcome === "waiting_for_network") {
            res.status(202).json({ messages: [userMessage], waitingForNetwork: true, runId: target.runId });
            return;
          }
          if (streamed.outcome !== "completed") throw new Error("Chat assistant reply was stopped before completion");
          messages = await persistAssistantReply(req, actor, streamed, target);
          await linkChatRunMessages(target.conversation, target.runId, messages);
          await logAssistantMessages(target.conversation, messages, streamed.replyingAgentId);
        } catch (error) {
          if (!(error instanceof ChatAssistantStreamError)) throw error;
          const agentId = chatReplyingAgentId(target.conversation);
          const failed = await persistAssistantFailure(target, error, agentId);
          messages = failed ? [failed] : [];
          await linkChatRunMessages(target.conversation, target.runId, messages);
          if (failed) await logAssistantMessages(target.conversation, messages, agentId);
        }
        res.status(201).json({ messages: [userMessage, ...messages] });
      } catch (err) {
        logger.warn({
          err: chatAssistantErrorForLog(err),
          conversationId: conversation.id,
        }, "chat assistant reply failed");
        if (err instanceof HttpError) {
          throw err;
        }
        res.status(502).json({
          error: CHAT_ASSISTANT_USER_ERROR_MESSAGE,
        });
      } finally {
        releaseGeneration();
      }
    },
  );

  const services: ChatRouteServices = { svc, assistantSvc, goalsSvc };
  return {
    router,
    services,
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
  };
}
