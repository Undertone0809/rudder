import type { Db } from "@rudderhq/db";
import {
  chatInlineAnnotationsFromStructuredPayload,
  type ChatAttachment,
  type ChatConversation,
  type ChatInlineAnnotation,
  type ChatMessage,
} from "@rudderhq/shared";
import { forbidden, HttpError } from "../errors.js";
import { logger } from "../middleware/logger.js";
import type { logActivity } from "../services/activity-log.js";
import type { PreparedChatInlineAnnotations } from "../services/chat-inline-annotations.js";
import type { chatService } from "../services/chats.js";
import type { PutFileResult, StorageService } from "../storage/types.js";
import type { getActorInfo } from "./authz.js";
import { validateUploadedMessageFiles, type uploadedMessageFiles } from "./chats.helpers.js";

type ChatService = ReturnType<typeof chatService>;
type ActorInfo = ReturnType<typeof getActorInfo>;

export type ChatAnnotationRouteInput = {
  clientMutationId?: string | null;
  clientMutationFingerprint?: string | null;
  provided: boolean;
  prepared: PreparedChatInlineAnnotations | null;
  storedAttachments?: PutFileResult[];
  onPersisted?: (messageId: string) => void;
};

export type ChatTurnContext = {
  chatTurnId: string;
  turnVariant: number;
};

export function turnContextFromUserMessage(userMessage: ChatMessage): ChatTurnContext {
  if (!userMessage.chatTurnId) {
    throw new Error("User message missing chat turn id");
  }
  return {
    chatTurnId: userMessage.chatTurnId,
    turnVariant: userMessage.turnVariant,
  };
}

export function annotationSources(annotations: ChatInlineAnnotation[]) {
  const messages = new Set<string>();
  const runs = new Set<string>();
  for (const annotation of annotations) {
    if (annotation.surface === "agent_run_transcript") {
      if (annotation.sourceRunId) runs.add(annotation.sourceRunId);
    } else if (annotation.sourceMessageId) {
      messages.add(annotation.sourceMessageId);
    }
  }
  return { annotationSourceMessageIds: [...messages], annotationSourceRunIds: [...runs] };
}

type ConversationRef = Pick<ChatConversation, "orgId" | "id">;
type UploadedFile = ReturnType<typeof uploadedMessageFiles>[number];

export function createChatAnnotationRouteHelpers(input: {
  db: Db;
  storage: StorageService;
  chats: ChatService;
  logActivity: typeof logActivity;
  assertLocalMutationAllowed: (conversation: ChatConversation) => void;
}) {
  function logChatActivity(
    conversation: ConversationRef,
    actor: ActorInfo | { actorType: "system"; actorId: string },
    action: string,
    details?: Record<string, unknown>,
  ) {
    return input.logActivity(input.db, {
      orgId: conversation.orgId,
      ...actor,
      action,
      entityType: "chat",
      entityId: conversation.id,
      ...(details !== undefined ? { details } : {}),
    });
  }

  function logAttachment(conversation: ConversationRef, actor: ActorInfo, attachment: ChatAttachment) {
    return logChatActivity(conversation, actor, "chat.attachment_added", {
      attachmentId: attachment.id,
      messageId: attachment.messageId,
      originalFilename: attachment.originalFilename,
      contentType: attachment.contentType,
    });
  }

  function fileOwner(actor: ActorInfo) {
    return {
      createdByAgentId: actor.agentId,
      createdByUserId: actor.actorType === "user" ? actor.actorId : null,
    };
  }

  async function addUserMessage(
    conversation: ChatConversation,
    body: string,
    actor: ActorInfo,
    editUserMessageId?: string | null,
    annotationInput?: ChatAnnotationRouteInput,
  ) {
    input.assertLocalMutationAllowed(conversation);
    let persistenceDisposition: "accepted" | "replayed" | null = null;
    const reportTransactionCommit = (messageId: string) => {
      if (persistenceDisposition) return;
      persistenceDisposition = "accepted";
      annotationInput?.onPersisted?.(messageId);
    };
    const reportIdempotentReplay = () => {
      if (persistenceDisposition) return;
      persistenceDisposition = "replayed";
    };
    const { provided, prepared, storedAttachments, clientMutationId } = annotationInput ?? {};
    const options = {
      ...(provided ? {
        structuredPayload: { inlineAnnotations: prepared?.annotations ?? [] },
        structuredPayloadProvided: true,
      } : {}),
      ...(storedAttachments?.length ? {
        attachments: storedAttachments.map((attachment) => ({ ...attachment, ...fileOwner(actor) })),
        ...(provided ? { attachmentFileIndexesByAnnotationId: prepared?.attachmentFileIndexesByAnnotationId } : {}),
      } : {}),
      ...(annotationInput?.onPersisted ? { onTransactionCommitted: reportTransactionCommit } : {}),
      ...(clientMutationId ? {
        clientMutationId,
        clientMutationFingerprint: annotationInput?.clientMutationFingerprint ?? null,
        onIdempotentReplay: reportIdempotentReplay,
      } : {}),
    };
    const userMessage = await input.chats.addUserChatMessage(
      conversation.id,
      conversation.orgId,
      body,
      editUserMessageId ?? null,
      ...(Object.keys(options).length ? [options] : []),
    );
    if (!persistenceDisposition) reportTransactionCommit(userMessage.id);
    const accepted = persistenceDisposition === "accepted";
    if (!accepted) {
      return { message: userMessage as ChatMessage, accepted: false };
    }
    const persistedAnnotations = chatInlineAnnotationsFromStructuredPayload(
      userMessage.structuredPayload,
    );

    await logChatActivity(conversation, actor, "chat.message_added", {
      messageId: userMessage.id,
      role: "user",
      kind: "message",
      editUserMessageId: editUserMessageId ?? null,
      annotationCount: persistedAnnotations.length,
      ...annotationSources(persistedAnnotations),
    });

    const storedObjectKeys = new Set(
      annotationInput?.storedAttachments?.map((attachment) => attachment.objectKey) ?? [],
    );
    await Promise.all(
      (userMessage.attachments ?? [])
        .filter((attachment) => storedObjectKeys.has(attachment.objectKey ?? ""))
        .map((attachment) => logAttachment(conversation, actor, attachment as ChatAttachment)),
    );

    return { message: userMessage as ChatMessage, accepted: true };
  }

  function storeFile(conversation: ConversationRef, file: UploadedFile, namespace: string) {
    return input.storage.putFile({
      orgId: conversation.orgId,
      namespace: `${namespace}/${conversation.id}`,
      originalFilename: file.originalname || null,
      contentType: (file.mimetype || "").toLowerCase(),
      body: file.buffer,
    });
  }

  async function attachFile(
    conversation: ConversationRef,
    messageId: string,
    file: UploadedFile,
    actor: ActorInfo,
  ) {
    const stored = await storeFile(conversation, file, "chats");
    const attachment = await input.chats.createAttachment({
      orgId: conversation.orgId,
      conversationId: conversation.id,
      messageId,
      provider: stored.provider,
      objectKey: stored.objectKey,
      contentType: stored.contentType,
      byteSize: stored.byteSize,
      sha256: stored.sha256,
      originalFilename: stored.originalFilename,
      ...fileOwner(actor),
    }) as ChatAttachment;
    await logAttachment(conversation, actor, attachment);
    return attachment;
  }

  async function attachFilesToUserMessage(
    conversation: ChatConversation,
    messageId: string,
    files: UploadedFile[],
    actor: ActorInfo,
  ) {
    input.assertLocalMutationAllowed(conversation);
    const attachments: ChatAttachment[] = [];
    for (const file of files) {
      const error = validateUploadedMessageFiles([file]);
      if (error) throw new HttpError(422, error);
      attachments.push(await attachFile(conversation, messageId, file, actor));
    }
    return attachments;
  }

  async function storeUserMessageFiles(
    conversation: ChatConversation,
    files: UploadedFile[],
    namespace: "chats" | "chat-queue-annotations" = "chats",
  ) {
    const storedFiles: PutFileResult[] = [];
    try {
      for (const file of files) {
        storedFiles.push(await storeFile(conversation, file, namespace));
      }
      return storedFiles;
    } catch (error) {
      await Promise.all(
        storedFiles.map((stored) =>
          input.storage.deleteObject(conversation.orgId, stored.objectKey).catch(() => undefined),
        ),
      );
      throw error;
    }
  }

  async function cleanupStoredUserMessageFiles(
    conversation: ChatConversation,
    storedFiles: Array<{ objectKey: string }>,
  ) {
    await Promise.all(
      storedFiles.map((stored) =>
        input.storage.deleteObject(conversation.orgId, stored.objectKey).catch((error) => {
          logger.warn(
            { err: error, conversationId: conversation.id, objectKey: stored.objectKey },
            "failed to clean up uncommitted chat attachment",
          );
        }),
      ),
    );
  }

  async function addAgentAuthoredMessage(
    conversation: ChatConversation,
    body: string,
    actor: ActorInfo,
  ) {
    input.assertLocalMutationAllowed(conversation);
    if (!actor.agentId) {
      throw forbidden("Agent authentication required");
    }

    const message = await input.chats.addMessage(conversation.id, {
      orgId: conversation.orgId,
      role: "assistant",
      kind: "message",
      body,
      replyingAgentId: actor.agentId,
    }) as ChatMessage;

    await input.logActivity(input.db, {
      orgId: conversation.orgId,
      actorType: "agent",
      actorId: actor.agentId,
      agentId: actor.agentId,
      runId: actor.runId,
      action: "chat.message_added",
      entityType: "chat",
      entityId: conversation.id,
      details: {
        messageId: message.id,
        role: "assistant",
        kind: "message",
        replyingAgentId: actor.agentId,
        source: "agent_direct_message",
      },
    });

    return message;
  }

  return {
    addAgentAuthoredMessage,
    addUserMessage,
    attachFile,
    attachFilesToUserMessage,
    logChatActivity,
    cleanupStoredUserMessageFiles,
    storeUserMessageFiles,
  };
}
