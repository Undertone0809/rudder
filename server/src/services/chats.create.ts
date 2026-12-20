import type { Db } from "@rudderhq/db";
import { chatContextLinks, chatConversations, chatMessages } from "@rudderhq/db";
import { normalizeChatInlineAnnotations, sanitizeChatStructuredPayload, type ChatConversation, type ChatInlineAnnotationInput, type ChatMessage } from "@rudderhq/shared";
import { and, asc, eq } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import { conflict, unprocessable } from "../errors.js";
import { logActivity } from "./activity-log.js";
import { assignChatToExistingMessengerGroup } from "./chat-family-groups.js";
import { asChatInlineAnnotationValidationQuery, validateCanonicalChatInlineAnnotations } from "./chat-inline-annotation-validation.js";
import { replaceDetachedChatTranscript } from "./chat-transcript-persistence.js";
import { chatTranscriptFromPayload, stripChatMetadataFromPayload } from "./chats.helpers.js";
import {
  ensureProductAnalyticsWorkCycle,
  recordProductAnalyticsChatCreated,
  recordProductAnalyticsEvent,
} from "./product-analytics.js";

type ContextLinkRow = typeof chatContextLinks.$inferSelect;

function chatCreationPath(data: Pick<CreateChatWithInitialMessageInput, "activity" | "contextLinks" | "initialMessage">) {
  const eventType = data.initialMessage.structuredPayload?.eventType;
  if (typeof eventType === "string" && eventType.startsWith("automation_")) return "automation";
  if (data.contextLinks?.some((link) => link.metadata?.source === "agent_integration")) return "integration";
  if (data.activity?.actorType === "agent") return "agent";
  if (data.activity?.actorType === "user") return "manual";
  return "system";
}

export type CreateChatInput = {
  title?: string;
  summary?: string | null;
  preferredAgentId?: string | null;
  modelOverride?: string | null;
  effortOverride?: string | null;
  issueCreationMode: "manual_approval" | "auto_create";
  planMode: boolean;
  createdByUserId: string | null;
  contextLinks?: Array<{
    entityType: "issue" | "project" | "agent" | "goal";
    entityId: string;
    metadata?: Record<string, unknown> | null;
  }>;
};

export async function createChatConversation(db: Db, orgId: string, data: CreateChatInput) {
  const created = await db.transaction(async (tx) => {
    const conversationId = randomUUID();
    const [conversation] = await tx
      .insert(chatConversations)
      .values({
        id: conversationId,
        orgId,
        title: data.title?.trim() || "New chat",
        summary: data.summary ?? null,
        preferredAgentId: data.preferredAgentId ?? null,
        modelOverride: data.modelOverride ?? null,
        effortOverride: data.effortOverride ?? null,
        issueCreationMode: data.issueCreationMode,
        planMode: data.planMode,
        createdByUserId: data.createdByUserId,
      })
      .returning();
    if (!conversation) throw new Error("Failed to create chat conversation");

    const contextLinks = data.contextLinks ?? [];
    if (contextLinks.length > 0) {
      await tx
        .insert(chatContextLinks)
        .values(contextLinks.map((link) => ({
          orgId,
          conversationId: conversation.id,
          entityType: link.entityType,
          entityId: link.entityId,
          metadata: link.metadata ?? null,
        })))
        .onConflictDoNothing();
    }
    await recordProductAnalyticsChatCreated(tx as unknown as Db, {
      orgId,
      conversationId: conversation.id,
      createdAt: conversation.createdAt,
      createdByUserId: conversation.createdByUserId,
      creationPath: "empty",
      planMode: conversation.planMode,
    });
    return conversation;
  });
  return created;
}

export type CreateChatWithInitialMessageInput = {
  initialClientMutationId?: string | null;
  initialClientMutationFingerprint?: string | null;
  messengerGroupId?: string | null;
  messengerGroupUserId?: string | null;
  title?: string;
  summary?: string | null;
  preferredAgentId?: string | null;
  modelOverride?: string | null;
  effortOverride?: string | null;
  issueCreationMode: "manual_approval" | "auto_create";
  planMode: boolean;
  createdByUserId: string | null;
  contextLinks?: Array<{
    entityType: "issue" | "project" | "agent" | "goal";
    entityId: string;
    metadata?: Record<string, unknown> | null;
  }>;
  initialMessage: {
    role: "user" | "assistant" | "system";
    kind: "message" | "ask_user" | "issue_proposal" | "operation_proposal" | "system_event";
    status: "streaming" | "completed" | "stopped" | "failed" | "interrupted";
    body: string;
    structuredPayload?: Record<string, unknown> | null;
    replyingAgentId?: string | null;
    chatTurnId?: string | null;
  };
  activity?: {
    actorType: "agent" | "user" | "system";
    actorId: string;
    agentId?: string | null;
    runId?: string | null;
  };
};

export async function createChatWithInitialMessage(
  db: Db,
  orgId: string,
  data: CreateChatWithInitialMessageInput,
  executor?: Db,
): Promise<{ conversation: ChatConversation; message: ChatMessage; replayed?: boolean }> {
  const persist = async (client: Db) => {
    const now = new Date();
    const normalizedBody = data.initialMessage.body.trim();
    const initialPayload = data.initialMessage.structuredPayload ?? null;
    const initialAnnotations = Array.isArray(initialPayload?.inlineAnnotations)
      ? normalizeChatInlineAnnotations(initialPayload.inlineAnnotations as ChatInlineAnnotationInput[])
      : [];
    const canonicalInitialPayload = initialAnnotations.length > 0
      ? { ...(initialPayload ?? {}), inlineAnnotations: initialAnnotations }
      : initialPayload;
    const hasInlineAnnotations = initialAnnotations.length > 0;
    if (!normalizedBody && !hasInlineAnnotations) throw unprocessable("Initial chat message body is required");
    const deterministicTitle = normalizedBody.replace(/\s+/g, " ").slice(0, 200) || "Run feedback";
    const conversationId = randomUUID();
    const [conversationRow] = await client
      .insert(chatConversations)
      .values({
        id: conversationId,
        orgId,
        title: data.title?.trim() || deterministicTitle,
        summary: data.summary ?? null,
        preferredAgentId: data.preferredAgentId ?? null,
        modelOverride: data.modelOverride ?? null,
        effortOverride: data.effortOverride ?? null,
        issueCreationMode: data.issueCreationMode,
        planMode: data.planMode,
        createdByUserId: data.createdByUserId,
        initialClientMutationId: data.initialClientMutationId ?? null,
        lastMessageAt: now,
        updatedAt: now,
      })
      .onConflictDoNothing()
      .returning();
    // The owner-scoped unique index also serializes simultaneous first sends
    // from the Rust ingress. Only the transaction that inserted may dispatch.
    if (!conversationRow) {
      if (!data.initialClientMutationId || !data.createdByUserId) {
        throw new Error("Failed to create chat conversation");
      }
      const [existing] = await client
        .select({ conversation: chatConversations, message: chatMessages })
        .from(chatConversations)
        .innerJoin(chatMessages, and(
          eq(chatMessages.orgId, chatConversations.orgId),
          eq(chatMessages.conversationId, chatConversations.id),
          eq(chatMessages.role, "user"),
        ))
        .where(and(
          eq(chatConversations.orgId, orgId),
          eq(chatConversations.createdByUserId, data.createdByUserId),
          eq(chatConversations.initialClientMutationId, data.initialClientMutationId),
        ))
        .orderBy(asc(chatMessages.createdAt), asc(chatMessages.id))
        .limit(1);
      // Older first turns stored the key only on the conversation.
      if (!existing || existing.message.body !== normalizedBody
        || (existing.message.clientMutationId !== null && existing.message.clientMutationId !== data.initialClientMutationId)
        || (existing.message.clientMutationFingerprint !== null
          && existing.message.clientMutationFingerprint !== data.initialClientMutationFingerprint)) {
        throw conflict("Chat mutation key was already used for different content");
      }
      return {
        conversation: existing.conversation as unknown as ChatConversation,
        message: existing.message as unknown as ChatMessage,
        replayed: true,
      };
    }

    const contextLinks = data.contextLinks ?? [];
    let contextRows: ContextLinkRow[] = [];
    if (contextLinks.length > 0) {
      contextRows = await client
        .insert(chatContextLinks)
        .values(contextLinks.map((link) => ({
          orgId,
          conversationId: conversationRow.id,
          entityType: link.entityType,
          entityId: link.entityId,
          metadata: link.metadata ?? null,
        })))
        .onConflictDoNothing()
        .returning();
    }

    if (initialAnnotations.length > 0) {
      await validateCanonicalChatInlineAnnotations(
        asChatInlineAnnotationValidationQuery(client),
        {
          orgId,
          conversationId: conversationRow.id,
          annotations: initialAnnotations,
          uploadedFileCount: 0,
        },
      );
    }

    const structuredPayload = sanitizeChatStructuredPayload(canonicalInitialPayload);
    const transcript = chatTranscriptFromPayload(structuredPayload);
    const persistedStructuredPayload = stripChatMetadataFromPayload(structuredPayload);
    const [messageRow] = await client
      .insert(chatMessages)
      .values({
        orgId,
        conversationId: conversationRow.id,
        role: data.initialMessage.role,
        kind: data.initialMessage.kind,
        status: data.initialMessage.status,
        body: normalizedBody,
        clientMutationId: data.initialClientMutationId ?? null,
        clientMutationFingerprint: data.initialClientMutationFingerprint ?? null,
        structuredPayload: persistedStructuredPayload,
        replyingAgentId: data.initialMessage.replyingAgentId ?? null,
        chatTurnId: data.initialMessage.chatTurnId ?? (data.initialMessage.role === "user" ? randomUUID() : null),
        turnVariant: 0,
        createdAt: now,
        updatedAt: now,
      })
      .returning();
    if (!messageRow) throw new Error("Failed to create initial chat message");
    if (transcript.length > 0) {
      await replaceDetachedChatTranscript(client, {
        orgId,
        messageId: messageRow.id,
        entries: transcript,
      });
    }

    if (data.messengerGroupId && data.messengerGroupUserId) {
      await assignChatToExistingMessengerGroup(client, {
        orgId,
        userId: data.messengerGroupUserId,
        groupId: data.messengerGroupId,
        conversationId: conversationRow.id,
      });
    }

    const creationPath = chatCreationPath(data);
    await recordProductAnalyticsChatCreated(client, {
      orgId,
      conversationId: conversationRow.id,
      createdAt: conversationRow.createdAt,
      createdByUserId: data.createdByUserId,
      actorType: creationPath === "automation"
        ? "automation"
        : data.activity?.actorType === "user" ? "human" : data.activity?.actorType,
      actorId: data.activity?.actorId ?? null,
      creationPath,
      planMode: data.planMode,
      initialRole: data.initialMessage.role,
    });

    if (data.initialMessage.role === "user" && data.createdByUserId) {
      const workCycleId = `chat:${conversationRow.id}`;
      await ensureProductAnalyticsWorkCycle(client, {
        orgId,
        workSurface: "chat",
        workId: conversationRow.id,
        workCycleId,
        actorId: data.createdByUserId,
        startedAt: messageRow.createdAt,
      });
      await recordProductAnalyticsEvent(client, {
        orgId,
        eventName: "human_work_started",
        occurredAt: messageRow.createdAt,
        sourceTransition: "chat.initial_message.create",
        confidence: "exact",
        actorType: "human",
        actorId: data.createdByUserId,
        entityType: "chat",
        entityId: conversationRow.id,
        workSurface: "chat",
        workId: conversationRow.id,
        workCycleId,
        origin: "human",
        dedupeKey: `human_work_started:${workCycleId}`,
        properties: { work_surface: "chat", origin: "human" },
      });
    }

    if (data.activity) {
      const activity = data.activity;
      await logActivity(client, {
        orgId,
        actorType: activity.actorType,
        actorId: activity.actorId,
        agentId: activity.agentId ?? null,
        runId: activity.runId ?? null,
        action: "chat.created",
        entityType: "chat",
        entityId: conversationRow.id,
        details: {
          title: conversationRow.title,
          contextLinkCount: contextLinks.length,
          modelOverride: conversationRow.modelOverride,
          effortOverride: conversationRow.effortOverride,
        },
      });
      await logActivity(client, {
        orgId,
        actorType: activity.actorType,
        actorId: activity.actorId,
        agentId: activity.agentId ?? null,
        runId: activity.runId ?? null,
        action: "chat.message_added",
        entityType: "chat",
        entityId: conversationRow.id,
        details: {
          messageId: messageRow.id,
          role: messageRow.role,
          kind: messageRow.kind,
          status: messageRow.status,
          preview: messageRow.body.slice(0, 280),
        },
      });
    }

    const conversation = {
      ...conversationRow,
      primaryIssue: null,
      latestReplyPreview: messageRow.role === "assistant" ? messageRow.body.slice(0, 280) : null,
      latestUserMessagePreview: messageRow.role === "user" ? messageRow.body.slice(0, 280) : null,
      userMessageCount: messageRow.role === "user" ? 1 : 0,
      contextLinks: contextRows.map((row) => ({ ...row, entity: null })),
      sourceMetadata: null,
      mutability: "native_chat" as const,
      lastReadAt: null,
      isPinned: false,
      isUnread: false,
      unreadCount: 0,
      needsAttention: false,
    } as ChatConversation;
    const { clientMutationId: _key, clientMutationFingerprint: _fingerprint, ...publicMessage } = messageRow;
    const message = {
      ...publicMessage,
      role: messageRow.role as ChatMessage["role"],
      kind: messageRow.kind as ChatMessage["kind"],
      status: messageRow.status as ChatMessage["status"],
      structuredPayload: persistedStructuredPayload,
      approval: null,
      attachments: [],
      transcript,
    } as ChatMessage;
    return { conversation, message };
  };

  if (executor) return persist(executor);
  return db.transaction(async (tx) => persist(tx as unknown as Db));
}
