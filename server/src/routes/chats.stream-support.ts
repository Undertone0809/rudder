import type { TranscriptEntry } from "@rudderhq/agent-runtime-utils";
import type {
  ChatAttachment,
  ChatConversation,
  ChatMessage,
} from "@rudderhq/shared";
import { createAssistantTextAccumulator } from "../services/chat-assistant.helpers.js";
import type { getActorInfo } from "./authz.js";
import type { ChatAnnotationRouteInput, createChatAnnotationRouteHelpers } from "./chats.annotation-routes.js";

export type { ChatStreamRouteContext } from "./chats.js";

export type ChatOutput =
  | { delta: string }
  | { entry: TranscriptEntry }
  | { resultKind: string; body: string };

export type AtomicChatFirstTurn = {
  conversation: ChatConversation;
  userMessage: ChatMessage;
  annotationFileIndexesByAnnotationId: Map<string, number[]>;
  uploadPrepared: boolean;
  expectedTitleForAutomaticGeneration: string | null;
  runtimeSnapshot: {
    agentId: string | null;
    model: string | null;
    effort: string | null;
  };
};

export type StartingChatGenerationGate = {
  generationReady: Promise<string | null>;
  stopApplied: Promise<void>;
  stopRequested: boolean;
  resolveGeneration: (generationId: string | null) => void;
  resolveStopApplied: () => void;
};

export const startingChatGenerationGates = new Map<string, StartingChatGenerationGate>();
export const CHAT_ASSISTANT_RECOVERABLE_FAILURE_FALLBACK_MESSAGE =
  "The assistant reply could not be completed. Rudder saved this attempt for diagnostics; retry when ready.";
export const CHAT_ASSISTANT_STOPPED_FALLBACK_MESSAGE =
  "Chat run stopped before a final reply. Continue the conversation to resume from the preserved context.";

export function createStartingChatGenerationGate(): StartingChatGenerationGate {
  let resolveGeneration!: (generationId: string | null) => void;
  let resolveStopApplied!: () => void;
  return {
    generationReady: new Promise<string | null>((resolve) => {
      resolveGeneration = resolve;
    }),
    stopApplied: new Promise<void>((resolve) => {
      resolveStopApplied = resolve;
    }),
    stopRequested: false,
    resolveGeneration,
    resolveStopApplied,
  };
}

export function outputAdmissionClosed(error: unknown): boolean {
  return Boolean(
    error
    && typeof error === "object"
    && "status" in error
    && Number((error as { status?: unknown }).status) === 409
    && "message" in error
    && (error as { message?: unknown }).message === "Chat-visible output admission is closed for this generation",
  );
}

export function normalizeMultipartMessageBody(
  body: Record<string, unknown> | undefined,
  firstTurn = false,
) {
  const normalized = { ...body };
  const jsonFields = firstTurn ? ["inlineAnnotations", "contextLinks"] : ["inlineAnnotations"];
  for (const key of jsonFields) {
    if (typeof normalized[key] !== "string") continue;
    try {
      normalized[key] = JSON.parse(normalized[key]);
    } catch {
      // Leave invalid JSON in place so the shared schema returns a normal 400.
    }
  }
  if (firstTurn) {
    if (normalized.planMode === "true") normalized.planMode = true;
    else if (normalized.planMode === "false") normalized.planMode = false;
  }
  for (const key of ["modelOverride", "effortOverride"]) {
    if (normalized[key] === "__rudder_agent_default__") normalized[key] = null;
  }
  return normalized;
}

type AnnotationHelpers = ReturnType<typeof createChatAnnotationRouteHelpers>;

export async function persistChatStreamUserMessageBeforeGeneration(input: Pick<
  AnnotationHelpers,
  "addUserMessage" | "storeUserMessageFiles" | "cleanupStoredUserMessageFiles"
> & {
  atomicFirstTurn?: AtomicChatFirstTurn;
  conversation: ChatConversation;
  body: string;
  editUserMessageId: string | null;
  preparedAnnotations: ChatAnnotationRouteInput["prepared"];
  inlineAnnotationsProvided: boolean;
  clientMutationId: string | null;
  clientMutationFingerprint: string | null;
  messageFiles: Parameters<AnnotationHelpers["storeUserMessageFiles"]>[1];
  actor: ReturnType<typeof getActorInfo>;
  releaseGeneration: () => void;
}) {
  const { conversation, atomicFirstTurn, messageFiles } = input;
  let storedAttachments: NonNullable<ChatAnnotationRouteInput["storedAttachments"]> = [];
  try {
    if (!atomicFirstTurn && messageFiles.length) {
      storedAttachments = await input.storeUserMessageFiles(conversation, messageFiles);
    }
  } catch (error) {
    input.releaseGeneration();
    throw error;
  }
  const startupGate = createStartingChatGenerationGate();
  startingChatGenerationGates.set(conversation.id, startupGate);
  if (atomicFirstTurn) {
    return { kind: "ready" as const, userMessage: atomicFirstTurn.userMessage, startupGate };
  }

  // A post-commit logging failure must not delete attachments owned by the message.
  let committedUserMessageId: string | null = null;
  const abortBeforeGeneration = async () => {
    startupGate.resolveGeneration(null);
    startingChatGenerationGates.delete(conversation.id);
    input.releaseGeneration();
    if (committedUserMessageId === null && storedAttachments.length) {
      const uncommitted = storedAttachments;
      storedAttachments = [];
      await input.cleanupStoredUserMessageFiles(conversation, uncommitted);
    }
  };
  try {
    const persistence = await input.addUserMessage(
      conversation,
      input.body,
      input.actor,
      input.editUserMessageId,
      {
        provided: input.inlineAnnotationsProvided,
        prepared: input.preparedAnnotations,
        storedAttachments,
        onPersisted: (messageId) => { committedUserMessageId = messageId; },
        clientMutationId: input.clientMutationId,
        clientMutationFingerprint: input.clientMutationFingerprint,
      },
    );
    if (!persistence.accepted) {
      await abortBeforeGeneration();
      return { kind: "replayed" as const, message: persistence.message };
    }
    return { kind: "ready" as const, userMessage: persistence.message, startupGate };
  } catch (error) {
    await abortBeforeGeneration();
    return { kind: "error" as const, error, messageId: committedUserMessageId };
  }
}

export function resolveStoppedAssistantState(input: {
  stopCutoff: { body: string; transcript: TranscriptEntry[] } | null;
  admittedAssistantBody: string;
  transcript: TranscriptEntry[];
  fallbackBody: string;
}) {
  if (!input.stopCutoff) {
    return {
      body: input.admittedAssistantBody.trim()
        ? input.admittedAssistantBody
        : input.fallbackBody,
      transcript: [...input.transcript],
    };
  }
  const accumulator = createAssistantTextAccumulator();
  for (const entry of input.stopCutoff.transcript) {
    if (entry.kind === "assistant") {
      accumulator.push(entry.text, entry.delta === true);
    }
  }
  return {
    body: input.stopCutoff.body.trim()
      ? input.stopCutoff.body
      : accumulator.fullText,
    transcript: input.stopCutoff.transcript,
  };
}

export function withMergedChatMessageAttachments(
  message: ChatMessage,
  additionalAttachments: ChatAttachment[],
): ChatMessage {
  const attachmentsById = new Map<string, ChatAttachment>();
  for (const attachment of message.attachments ?? []) {
    attachmentsById.set(attachment.id, attachment);
  }
  for (const attachment of additionalAttachments) {
    attachmentsById.set(attachment.id, attachment);
  }
  return {
    ...message,
    attachments: [...attachmentsById.values()],
  };
}
