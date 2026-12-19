import { isAgentRuntimeNetworkSuspension, type AgentRuntimeExecutionContext, type TranscriptEntry } from "@rudderhq/agent-runtime-utils";
import type { Db } from "@rudderhq/db";
import type {
  AgentRuntimeType,
  ChatContextLink,
  ChatConversation,
  ChatRuntimeDescriptor,
} from "@rudderhq/shared";
import {
  createRudderInlineVisualStreamSuppressor,
  redactRudderInlineVisualSources,
  shortRefFor,
  stripRudderInlineVisualPlacements,
} from "@rudderhq/shared";
import { randomUUID } from "node:crypto";
import { createLocalAgentJwt } from "../agent-auth-jwt.js";
import { discoverAgentRuntimeModels, findServerAdapter } from "../agent-runtimes/index.js";
import type { StorageService } from "../storage/types.js";
import { agentRunContextService } from "./agent-run-context.js";
import { agentService } from "./agents.js";
import { chatAgentRunService } from "./chat-agent-runs.js";
import { asRecord, asString, buildConversationPrompt, buildMissingResultSentinelRepairPrompt, CHAT_RESULT_SENTINEL_PREFIX, CHAT_UNSUPPORTED_ADAPTER_TYPES, ChatAssistantResult, ChatAssistantStreamError, ChatAttachmentPromptReference, chatExecutionConfig, createAssistantTextAccumulator, createSentinelStream, extractCodexInlineVisualArtifacts, extractGeneratedAttachments, extractRudderInlineVisualArtifacts, finalBodyFromRawAssistantText, GenerateChatAssistantReplyInput, linkedGoalIdForChat, linkedIssueIdsForChat, linkedProjectIdForChat, maybeEmitAssistantDelta, maybeEmitAssistantState, maybeEmitObservedTranscriptEntry, maybeEmitTranscriptEntry, modelLabel, parseAssistantTextBlock, parseCompletedAssistantReply, partialBodyFromRawAssistantText, prepareChatAttachmentReferences, recoverableFailureMessage, redactChatInlineVisualDiagnosticText, ResolvedChatRuntimeSource, resultText, safeTrim, shouldSuppressChatTranscriptEntry, StreamChatAssistantReplyInput, StreamChatAssistantReplyResult, stubAgent, summarizeRuntimeSkills, unavailableAgentDescriptor, unconfiguredDescriptor, type ChatRecoverableFailureCode } from "./chat-assistant.helpers.js";
import { userImageContentPathsFromMessages } from "./chat-assistant.proposal-validation.js";
import { enrichConversationRuntimeDescriptors } from "./chat-assistant.runtime-batch.js";
import {
  applyChatRuntimeOverrides,
  chatEffortFromConfig,
} from "./chat-assistant.runtime-overrides.js";
import { preflightManagedAgentWorkspace } from "./managed-workspace-preflight.js";
import {
  executeAdapterWithModelFallbacks,
  projectPrimaryRuntimeConfig,
} from "./runtime-kernel/model-fallback.js";
export * from "./chat-assistant.helpers.js";
export * from "./chat-assistant.runtime-overrides.js";

function chatRuntimePreparationStreamError(error: unknown) {
  const rawMessage = error instanceof Error ? error.message : String(error);
  const safeContextSource = rawMessage.replace(/[?#][^\s]*/g, "");
  const skillMatch = safeContextSource.match(
    /\borganization skill\s+["'`]?([a-z0-9][a-z0-9._-]{0,127})/i,
  );
  const skill = skillMatch?.[1]?.replace(/[.,:;]+$/, "") || null;
  const file = /(?:^|[/\\])SKILL\.md(?=$|[\s"'`:),])/i.test(safeContextSource)
    ? "SKILL.md"
    : null;
  const context = skill
    ? `organization skill "${skill}"${file ? ` file "${file}"` : ""}`
    : file
      ? `runtime file "${file}"`
      : "the configured runtime skills and files";
  const userMessage = skill
    ? `Could not prepare organization skill "${skill}"${file ? ` file "${file}"` : ""}. Check that its installed files are available, then retry.`
    : file
      ? `Could not prepare runtime file "${file}". Check that the file is available, then retry.`
      : "Could not prepare the configured runtime skills or files. Check the agent runtime and skill configuration, then retry.";
  return new ChatAssistantStreamError(
    `Chat runtime preparation failed for ${context}`,
    "",
    [],
    {
      errorCode: "chat_runtime_preparation_failed",
      userMessage,
      retryable: true,
      failurePhase: "runtime_boot",
      action: "retry",
    },
  );
}

function chatRuntimeAvailabilityStreamError(errorMessage?: string | null) {
  const candidate = errorMessage?.trim() ?? "";
  const safeKnownMessage = (
    candidate === "Choose a chat agent before sending messages."
    || candidate === "The selected chat agent is unavailable. Choose another agent before sending messages."
    || candidate === "The selected agent runtime is not registered with Rudder Chat."
    || candidate === "The current user has not configured a chat model yet."
    || /^Unknown chat adapter type: [a-z0-9_-]+$/i.test(candidate)
  )
    ? candidate
    : "The assistant runtime is not configured or available. Check the selected agent runtime, then retry.";
  return new ChatAssistantStreamError(
    safeKnownMessage,
    "",
    [],
    {
      errorCode: "chat_runtime_boot_failed",
      userMessage: safeKnownMessage,
      retryable: false,
      failurePhase: "runtime_boot",
      action: "repair_runtime",
    },
  );
}

function combineChatUsage(
  primary: { inputTokens: number; outputTokens: number; cachedInputTokens?: number } | null | undefined,
  repair: { inputTokens: number; outputTokens: number; cachedInputTokens?: number } | null | undefined,
) {
  if (!primary && !repair) return null;
  if (!repair) return primary ? { ...primary } : null;
  if (!primary) return { ...repair };
  return {
    inputTokens: primary.inputTokens + repair.inputTokens,
    outputTokens: primary.outputTokens + repair.outputTokens,
    cachedInputTokens: (primary.cachedInputTokens ?? 0) + (repair.cachedInputTokens ?? 0),
    primary: { ...primary },
    repair: { ...repair },
  };
}

export function chatAssistantService(
  db: Db,
  storage?: StorageService,
  ownership: { nativeLocalChatOwner?: "rust" } = {},
) {
  // Installation-level compatibility boundary, never a request routing choice.
  // Check the exact captured execution target so a concurrent Agent edit cannot
  // turn a positively classified legacy request into Native execution in Node.
  const nativeLocalChatOwnedByRust = ownership.nativeLocalChatOwner === "rust";
  const isRustOwnedRuntime = (type: string) => nativeLocalChatOwnedByRust
    && (type === "codex_local" || type === "hermes_local");
  const assertCompatibilityRuntime = (type: string) => {
    if (isRustOwnedRuntime(type)) throw new Error("This local chat runtime is owned by Rust Native Chat. Send through the native route.");
  };
  const agentsSvc = agentService(db);
  const runContextSvc = agentRunContextService(db);
  const chatRunsSvc = chatAgentRunService(db);

  type ChatRuntimeOptions = {
    prepareRuntimeConfig?: boolean;
    materializeManagedInstructions?: boolean;
    materializeMissingRuntimeSkills?: boolean;
  };
  type InvocationConversation = Pick<
    ChatConversation,
    "id" | "orgId" | "preferredAgentId" | "modelOverride" | "effortOverride" | "primaryIssueId" | "contextLinks" | "planMode"
  >;
  type RuntimeSnapshot = Pick<GenerateChatAssistantReplyInput, "agentIdSnapshot" | "modelSnapshot" | "effortSnapshot">;

  async function resolveChatInvocation(input: RuntimeSnapshot & {
    conversation: InvocationConversation;
    contextLinks: ChatContextLink[];
    prepareExecutionContext?: boolean;
    materializeManagedInstructions?: boolean;
    materializeMissingRuntimeSkills?: boolean;
  }) {
    const runtimeSource = await resolveConversationRuntime(
      input.conversation,
      {
        prepareRuntimeConfig: input.prepareExecutionContext !== false,
        materializeManagedInstructions: input.materializeManagedInstructions,
        materializeMissingRuntimeSkills: input.materializeMissingRuntimeSkills,
        ...(input.agentIdSnapshot !== undefined ? { agentIdSnapshot: input.agentIdSnapshot } : {}),
        ...(input.modelSnapshot !== undefined ? { modelSnapshot: input.modelSnapshot } : {}),
        ...(input.effortSnapshot !== undefined ? { effortSnapshot: input.effortSnapshot } : {}),
      },
    );
    function unavailable(availabilityError: string) {
      return {
        runtimeSource,
        adapter: null,
        config: null,
        linkedIssueIds: [] as string[],
        linkedProjectId: null,
        linkedGoalId: null,
        resolvedWorkspace: null,
        sceneContext: null,
        availabilityError,
      };
    }
    if (!runtimeSource.descriptor.available) {
      return unavailable(runtimeSource.descriptor.error ?? "Chat assistant is not configured");
    }
    if (!runtimeSource.agentRuntimeType || !runtimeSource.agentRuntimeConfig || !runtimeSource.runtimeAgent) {
      return unavailable(runtimeSource.descriptor.error ?? "Chat runtime is not configured");
    }
    const adapter = findServerAdapter(runtimeSource.agentRuntimeType);
    if (!adapter) return unavailable(`Unknown chat adapter type: ${runtimeSource.agentRuntimeType}`);

    const config = chatExecutionConfig(
      input.conversation,
      runtimeSource.agentRuntimeType,
      runtimeSource.agentRuntimeConfig,
    );
    const linkedIssueIds = linkedIssueIdsForChat(input.conversation, input.contextLinks);
    const linkedProjectId = linkedProjectIdForChat(input.contextLinks);
    const linkedGoalId = linkedGoalIdForChat(input.contextLinks);
    const invocation = {
      runtimeSource,
      adapter,
      config,
      linkedIssueIds,
      linkedProjectId,
      linkedGoalId,
      availabilityError: null,
    };
    if (input.prepareExecutionContext === false) {
      return { ...invocation, resolvedWorkspace: null, sceneContext: null };
    }
    const resolvedWorkspace = await runContextSvc.resolveWorkspaceForRun(
      runtimeSource.runtimeAgent,
      {
        issueId: input.conversation.primaryIssueId ?? linkedIssueIds[0] ?? null,
        projectId: linkedProjectId,
      },
      null,
    );

    const sceneContext = await runContextSvc.buildSceneContext({
      scene: "chat",
      agent: runtimeSource.runtimeAgent,
      resolvedWorkspace,
      runtimeConfig: config,
      issueId: input.conversation.primaryIssueId ?? linkedIssueIds[0] ?? null,
      chatConversationId: input.conversation.id,
    });

    return { ...invocation, resolvedWorkspace, sceneContext };
  }

  function unavailableRuntime(
    descriptor: ChatRuntimeDescriptor,
    runtimeAgent: (NonNullable<ResolvedChatRuntimeSource["runtimeAgent"]> & { agentRuntimeType: AgentRuntimeType }) | null = null,
  ): ResolvedChatRuntimeSource {
    return {
      descriptor,
      runtimeAgent,
      agentRuntimeType: runtimeAgent ? runtimeAgent.agentRuntimeType : null,
      agentRuntimeConfig: null,
      runtimeSkills: [],
    };
  }

  async function resolveAgentRuntime(
    orgId: string,
    agentId: string,
    options?: ChatRuntimeOptions,
  ): Promise<ResolvedChatRuntimeSource> {
    const agent = await agentsSvc.getInternalById(agentId);
    if (!agent || agent.orgId !== orgId || agent.status === "terminated") {
      return unavailableRuntime(unavailableAgentDescriptor({
        sourceLabel: "Selected agent",
        runtimeAgentId: null,
        agentRuntimeType: null,
        model: null,
        error: "The selected chat agent is unavailable. Choose another agent before sending messages.",
      }));
    }

    const agentRuntimeType = agent.agentRuntimeType as AgentRuntimeType;
    const runtimeAgent = {
      id: agent.id,
      orgId: agent.orgId,
      name: agent.name,
      agentRuntimeType,
      agentRuntimeConfig: asRecord(agent.agentRuntimeConfig) ?? {},
    };
    const descriptor = {
      sourceLabel: agent.name,
      runtimeAgentId: agent.id,
      agentRuntimeType,
    };
    const adapter = findServerAdapter(agentRuntimeType);
    if (!adapter || CHAT_UNSUPPORTED_ADAPTER_TYPES.has(agentRuntimeType)) {
      return unavailableRuntime(unavailableAgentDescriptor({
        ...descriptor,
        model: modelLabel(runtimeAgent.agentRuntimeConfig),
        error: adapter
          ? "The current user has not configured a chat model yet."
          : "The selected agent runtime is not registered with Rudder Chat.",
      }), runtimeAgent);
    }

    let runtimeSkills: ResolvedChatRuntimeSource["runtimeSkills"] = [];
    if (options?.prepareRuntimeConfig !== false) {
      assertCompatibilityRuntime(agentRuntimeType);
      const preparationAgent = {
        ...runtimeAgent,
        role: agent.role,
        workspaceKey: agent.workspaceKey,
        status: agent.status,
        metadata: agent.metadata ?? null,
      };
      const agentRuntimeConfig = options?.materializeManagedInstructions
        ? await runContextSvc.materializeManagedInstructionsForRun({ ...preparationAgent })
        : runtimeAgent.agentRuntimeConfig;
      const prepared = await runContextSvc.prepareRuntimeConfig({
        scene: "chat",
        materializeMissingRuntimeSkills: options?.materializeMissingRuntimeSkills !== false,
        agent: { ...preparationAgent, agentRuntimeConfig },
      });
      runtimeAgent.agentRuntimeConfig = prepared?.runtimeConfig ?? agentRuntimeConfig;
      runtimeSkills = summarizeRuntimeSkills(prepared?.runtimeSkillEntries ?? []);
    }
    const { agentRuntimeConfig } = runtimeAgent;
    return {
      descriptor: {
        sourceType: "agent",
        ...descriptor,
        model: modelLabel(agentRuntimeConfig) ?? "Default model",
        effort: chatEffortFromConfig(agentRuntimeType, agentRuntimeConfig),
        available: true,
        error: null,
      },
      runtimeAgent,
      agentRuntimeType,
      agentRuntimeConfig,
      runtimeSkills,
    };
  }

  async function resolveConversationRuntime(
    conversation: Pick<ChatConversation, "orgId" | "preferredAgentId" | "modelOverride" | "effortOverride">,
    options?: ChatRuntimeOptions & RuntimeSnapshot,
  ) {
    const preferredAgentId = options && Object.prototype.hasOwnProperty.call(options, "agentIdSnapshot")
      ? safeTrim(options.agentIdSnapshot)
      : conversation.preferredAgentId;
    if (!preferredAgentId) {
      return unavailableRuntime(unconfiguredDescriptor("Choose a chat agent before sending messages."));
    }
    const agentRuntime = await resolveAgentRuntime(conversation.orgId, preferredAgentId, options);
    if (!agentRuntime.agentRuntimeType || !agentRuntime.agentRuntimeConfig || !agentRuntime.runtimeAgent) {
      return agentRuntime;
    }
    const model = options && Object.prototype.hasOwnProperty.call(options, "modelSnapshot")
      ? safeTrim(options.modelSnapshot)
      : safeTrim(conversation.modelOverride);
    const effort = options && Object.prototype.hasOwnProperty.call(options, "effortSnapshot")
      ? safeTrim(options.effortSnapshot)
      : conversation.effortOverride == null
        ? undefined
        : safeTrim(conversation.effortOverride);
    if (!model && effort === undefined) return agentRuntime;
    const shouldValidateRuntimeEffort = effort !== undefined
      || chatEffortFromConfig(agentRuntime.agentRuntimeType, agentRuntime.agentRuntimeConfig) !== null;
    let runtimeModelCatalog: Awaited<ReturnType<typeof discoverAgentRuntimeModels>>;
    if (
      !isRustOwnedRuntime(agentRuntime.agentRuntimeType)
      && shouldValidateRuntimeEffort
      && ["codex_local", "opencode_local", "pi_local", "cursor"].includes(agentRuntime.agentRuntimeType)
    ) {
      try {
        runtimeModelCatalog = await discoverAgentRuntimeModels(agentRuntime.agentRuntimeType);
      } catch {
        // Model discovery is advisory. Preserve the configured runtime when
        // a local CLI probe is unavailable; the adapter will still validate
        // against its built-in contract where one exists.
        runtimeModelCatalog = undefined;
      }
    }
    const derivedConfig = applyChatRuntimeOverrides(
      agentRuntime.agentRuntimeType,
      agentRuntime.agentRuntimeConfig,
      model,
      effort,
      runtimeModelCatalog,
    );
    return {
      ...agentRuntime,
      descriptor: {
        ...agentRuntime.descriptor,
        model: model ?? agentRuntime.descriptor.model,
        effort: chatEffortFromConfig(agentRuntime.agentRuntimeType, derivedConfig),
      },
      runtimeAgent: {
        ...agentRuntime.runtimeAgent,
        agentRuntimeConfig: derivedConfig,
      },
      agentRuntimeConfig: derivedConfig,
    };
  }

  async function conversationDescriptor(conversation: Parameters<typeof resolveConversationRuntime>[0]) {
    const resolved = await resolveConversationRuntime(conversation, {
      prepareRuntimeConfig: !nativeLocalChatOwnedByRust,
      materializeMissingRuntimeSkills: false,
    });
    return resolved.descriptor;
  }

  async function enrichConversation<T extends ChatConversation>(conversation: T): Promise<T> {
    const chatRuntime = await conversationDescriptor(conversation);
    let shortRef = conversation.shortRef;
    if (!shortRef) {
      try {
        shortRef = shortRefFor("chat", conversation.id);
      } catch {
        shortRef = undefined;
      }
    }
    return {
      ...conversation,
      ...(shortRef ? { shortRef } : {}),
      chatRuntime,
    };
  }

  async function enrichConversations<T extends ChatConversation>(conversations: T[]): Promise<T[]> {
    return enrichConversationRuntimeDescriptors(conversations, conversationDescriptor);
  }

  async function availability(conversation: InvocationConversation, prepareExecutionContext: boolean) {
    const { runtimeSource, availabilityError } = await resolveChatInvocation({
      conversation,
      contextLinks: conversation.contextLinks,
      prepareExecutionContext,
      materializeMissingRuntimeSkills: false,
    });
    const { descriptor } = runtimeSource;
    return descriptor.available && !availabilityError
      ? { ...descriptor, available: true as const }
      : { ...descriptor, available: false as const, error: availabilityError ?? descriptor.error };
  }

  async function streamChatAssistantReply(
    input: StreamChatAssistantReplyInput,
  ): Promise<StreamChatAssistantReplyResult> {
    const resolvedInvocation = await resolveChatInvocation({
      conversation: input.conversation,
      contextLinks: input.contextLinks,
      materializeManagedInstructions: true,
      materializeMissingRuntimeSkills: true,
      agentIdSnapshot: input.agentIdSnapshot,
      modelSnapshot: input.modelSnapshot,
      effortSnapshot: input.effortSnapshot,
    }).catch((error) => {
      throw chatRuntimePreparationStreamError(error);
    });
    if (resolvedInvocation.availabilityError) {
      throw chatRuntimeAvailabilityStreamError(
        resolvedInvocation.availabilityError,
      );
    }
    const {
      runtimeSource,
      adapter,
      config,
      linkedIssueIds,
      linkedProjectId,
      linkedGoalId,
      sceneContext,
    } = resolvedInvocation;
    if (
      !adapter ||
      !config ||
      !sceneContext ||
      !runtimeSource.agentRuntimeType ||
      !runtimeSource.descriptor.runtimeAgentId
    ) {
      throw chatRuntimeAvailabilityStreamError();
    }
    const runtimeAgentType = runtimeSource.agentRuntimeType;
    const runtimeAgentId = runtimeSource.descriptor.runtimeAgentId;
    const resultSentinel = `${CHAT_RESULT_SENTINEL_PREFIX}${randomUUID()}__`;
    const recoveredChatRun = input.resumeRunId
      ? await chatRunsSvc.adoptRecoveredRun(
          input.resumeRunId,
          input.resumeRunOwnerToken ?? "",
        )
      : null;
    const chatRun = recoveredChatRun
      ?? await chatRunsSvc.createRun({
          conversation: input.conversation,
          agentId: runtimeAgentId,
          triggerDetail: input.stream ? "chat_assistant_reply_stream" : "chat_assistant_reply",
          userMessageId: input.userMessageId ?? null,
          chatTurnId: input.chatTurnId ?? null,
          turnVariant: input.turnVariant ?? 0,
          linkedIssueIds,
          linkedProjectId,
          linkedGoalId,
          runtimeType: runtimeAgentType,
          model: runtimeSource.descriptor.model ?? null,
          runContext: {
            ...(input.runContext ?? {}),
            managedMcpPolicySnapshot: config.managedExternalMcpBindings ?? [],
          },
        });
    if (!chatRun) {
      throw new Error("The waiting Chat run could not be reattached");
    }
    const runId = chatRun.id;
    await input.onRunCreated?.(runId);
    let runFinalized = false;
    const finalizeChatRun = async (
      finalState: Parameters<typeof chatRunsSvc.finalizeRun>[1],
    ) => {
      const finalized = await chatRunsSvc.finalizeRun(runId, finalState);
      runFinalized = true;
      return finalized;
    };
    const runtimeFailureMessage = (error: unknown) => redactChatInlineVisualDiagnosticText(
      error instanceof Error ? error.message : String(error),
      "Chat runtime failed while handling private presentation data",
    );
    const finalizeUnhandledRunFailure = async (error: unknown) => {
      if (runFinalized) return;
      const errorCode = (error as { errorCode?: unknown } | null)?.errorCode;
      await finalizeChatRun({
        status: "failed",
        error: runtimeFailureMessage(error),
        errorCode: typeof errorCode === "string"
          ? redactChatInlineVisualDiagnosticText(errorCode, "chat_runtime_exception")
          : "chat_runtime_exception",
        resultJson: {
          outcome: "failed",
          recoverable: true,
          fallbackEnvelope: true,
        },
      });
    };
    const assistantTextAccumulator = createAssistantTextAccumulator();
    const sentinelStream = createSentinelStream(resultSentinel);
    const inlineVisualStream = createRudderInlineVisualStreamSuppressor();
    const commentaryInlineVisualStream = createRudderInlineVisualStreamSuppressor();
    const transcriptInlineVisualStream = createRudderInlineVisualStreamSuppressor();
    let transcriptDeltaOpen = false;
    let transcriptDeltaCarry = "";
    let stopCutoffPartialBody: string | null = null;
    const visiblePartialBody = () => redactRudderInlineVisualSources(
      partialBodyFromRawAssistantText(assistantTextAccumulator.fullText, resultSentinel)
      || (safeTrim(sentinelStream.visibleText) ?? ""),
    );
    const freezeStopCutoff = () => {
      stopCutoffPartialBody ??= visiblePartialBody();
    };
    const isStopped = () => input.abortSignal?.aborted === true;
    let removeAbortListener: (() => void) | null = null;
    if (input.abortSignal) {
      const abortSignal = input.abortSignal;
      if (abortSignal.aborted) {
        freezeStopCutoff();
      } else {
        abortSignal.addEventListener("abort", freezeStopCutoff, { once: true });
        removeAbortListener = () => abortSignal.removeEventListener("abort", freezeStopCutoff);
      }
    }
    type StoppedReply = Extract<StreamChatAssistantReplyResult, { outcome: "stopped" }>;
    let stoppedReplyPromise: Promise<StoppedReply> | null = null;
    const finalizeStoppedReply = (): Promise<StoppedReply> => {
      if (stoppedReplyPromise) return stoppedReplyPromise;
      freezeStopCutoff();
      const partialBody = stopCutoffPartialBody ?? "";
      stoppedReplyPromise = (async () => {
        await maybeEmitAssistantState(input.onAssistantState, "stopped");
        if (!runFinalized) {
          await finalizeChatRun({
            status: "cancelled",
            error: "Chat run stopped before completion",
            errorCode: "chat_stopped",
            resultJson: {
              outcome: "stopped",
              partialBody,
            },
          });
        }
        return {
          outcome: "stopped",
          partialBody,
          replyingAgentId: runtimeAgentId,
        };
      })();
      return stoppedReplyPromise;
    };
    const guardActiveRun = async <T>(operation: () => T | Promise<T>): Promise<T> => {
      try {
        return await operation();
      } catch (error) {
        if (isStopped()) throw error;
        await finalizeUnhandledRunFailure(error);
        throw error;
      }
    };
    let cleanupPreparedAttachments: (() => Promise<void>) | null = null;
    let durableTranscriptImages = new Map<string, { contentPath: string; displayName: string }>();
    try {
      let parser = adapter.parseStdoutLine;
      let stdoutLineBuffer = "";
      const {
        rudderWorkspace,
        rudderWorkspaces,
        rudderRuntimeServiceIntents,
        rudderScene,
        rudderStartupContext,
        rudderStartupContextMetrics,
      } = sceneContext;
      await guardActiveRun(() => preflightManagedAgentWorkspace({
        agentHome: asString(rudderWorkspace.agentHome),
        instructionsDir: asString(rudderWorkspace.instructionsDir),
        memoryDir: asString(rudderWorkspace.memoryDir),
        lifeDir: asString(rudderWorkspace.lifeDir),
        skillsDir: asString(rudderWorkspace.agentSkillsDir),
      }));
      const preparedAttachments = await guardActiveRun(() => prepareChatAttachmentReferences({
        runtimeType: runtimeAgentType,
        messages: input.messages,
        storage,
        runId,
      }));
      cleanupPreparedAttachments = preparedAttachments.cleanup;
      durableTranscriptImages = new Map(
        input.messages
          .slice(-12)
          .flatMap((message) => message.attachments)
          .flatMap((attachment) => {
            const localPath = preparedAttachments.references.get(attachment.id)?.localPath;
            return localPath && attachment.contentPath
              ? [[localPath, {
                contentPath: attachment.contentPath,
                displayName: attachment.originalFilename ?? "image",
              }] as const]
              : [];
          }),
      );
      const prompt = await guardActiveRun(() => buildConversationPrompt(
        input,
        runtimeSource,
        resultSentinel,
        typeof rudderWorkspace.orgResourcesPrompt === "string" ? rudderWorkspace.orgResourcesPrompt : "",
        preparedAttachments.references,
      ));

      const processTranscriptEntries = async (entries: TranscriptEntry[]) => {
        for (const entry of entries) {
          if (isStopped()) return;
          if (entry.kind === "tool_call") {
            await maybeEmitAssistantState(input.onAssistantState, "tool_busy");
            if (isStopped()) return;
          }
          if (entry.kind === "assistant") {
            let projected: TranscriptEntry;
            if (entry.phase === "commentary") {
              // Preserve token whitespace while filtering private visuals across deltas.
              const text = entry.delta === true
                ? commentaryInlineVisualStream.push(entry.text)
                : redactRudderInlineVisualSources(entry.text);
              if (!text) continue;
              projected = {
                kind: "assistant",
                ts: entry.ts,
                text,
                ...(entry.delta === true ? { delta: true } : {}),
                phase: "commentary",
                ...(entry.segmentId ? { segmentId: entry.segmentId } : {}),
              };
            } else {
              const delta = assistantTextAccumulator.push(entry.text, entry.delta === true);
              if (!delta) continue;
              const text = inlineVisualStream.push(sentinelStream.push(delta));
              const textBlock = parseAssistantTextBlock(assistantTextAccumulator.fullText);
              if (!text || textBlock) continue;
              projected = { kind: "assistant", ts: entry.ts, text, delta: true };
            }
            await maybeEmitObservedTranscriptEntry(input.onObservedTranscriptEntry, projected);
            if (isStopped()) return;
            await maybeEmitTranscriptEntry(input.onTranscriptEntry, projected);
            if (isStopped()) return;
            await chatRunsSvc.appendTranscriptEntry(chatRun, projected);
            continue;
          }
          const suppressTranscriptSource = (text: string, delta = false) => {
            const hideResidualWidgetSource = (output: string) => (
              /<div\b[^>]*\bid\s*=\s*["']widget["']/i.test(output)
                ? `[private inline visual source omitted]${output.endsWith("\n") ? "\n" : ""}`
                : output
            );
            if (delta) {
              // Thinking deltas are arbitrary stream fragments. Preserve continuity
              // and admit only complete logical lines so raw widget markup cannot be
              // projected before an opening marker or tag finishes across chunks.
              transcriptDeltaOpen = true;
              transcriptDeltaCarry += text;
              if (Buffer.byteLength(transcriptDeltaCarry, "utf8") > 256 * 1024) {
                transcriptDeltaCarry = "";
                transcriptDeltaOpen = false;
                return "[oversized transcript delta omitted]";
              }
              let output = "";
              let newline = transcriptDeltaCarry.indexOf("\n");
              while (newline >= 0) {
                output += hideResidualWidgetSource(
                  transcriptInlineVisualStream.push(transcriptDeltaCarry.slice(0, newline + 1)),
                );
                transcriptDeltaCarry = transcriptDeltaCarry.slice(newline + 1);
                newline = transcriptDeltaCarry.indexOf("\n");
              }
              return output;
            }
            // Complete transcript entries are logical records. The synthetic newline
            // lets own-line markers advance the shared state machine when a runtime
            // reports START/body/END as separate non-delta entries.
            let output = "";
            if (transcriptDeltaOpen) {
              if (transcriptDeltaCarry) {
                output += hideResidualWidgetSource(
                  transcriptInlineVisualStream.push(`${transcriptDeltaCarry}\n`),
                );
                transcriptDeltaCarry = "";
              }
              transcriptDeltaOpen = false;
            }
            const admittedRecord = transcriptInlineVisualStream.push(`${text}\n`);
            const recordOutput = admittedRecord.endsWith("\n")
              ? admittedRecord.slice(0, -1)
              : admittedRecord;
            return output + hideResidualWidgetSource(recordOutput);
          };
          let structuredTranscriptNodes = 0;
          let structuredTranscriptBytes = 0;
          const suppressStructuredTranscriptValue = (value: unknown, depth = 0): unknown => {
            structuredTranscriptNodes += 1;
            if (structuredTranscriptNodes > 1_000) return "[bounded transcript value omitted]";
            if (typeof value === "string") {
              structuredTranscriptBytes += Buffer.byteLength(value, "utf8");
              if (structuredTranscriptBytes > 256 * 1024) return "[bounded transcript value omitted]";
              return suppressTranscriptSource(value);
            }
            if (depth >= 8) return "[bounded transcript value omitted]";
            if (Array.isArray(value)) {
              return value.slice(0, 100).map((item) => suppressStructuredTranscriptValue(item, depth + 1));
            }
            if (value && typeof value === "object") {
              const output: Record<string, unknown> = {};
              for (const [index, [key, item]] of Object.entries(value as Record<string, unknown>)
                .slice(0, 100)
                .entries()) {
                structuredTranscriptBytes += Buffer.byteLength(key, "utf8");
                const sanitizedKey = structuredTranscriptBytes > 256 * 1024
                  ? `[bounded-key-${index}]`
                  : suppressTranscriptSource(key) || `[redacted-key-${index}]`;
                let uniqueKey = sanitizedKey;
                let suffix = 1;
                while (Object.hasOwn(output, uniqueKey)) {
                  uniqueKey = `${sanitizedKey}-${suffix}`;
                  suffix += 1;
                }
                output[uniqueKey] = suppressStructuredTranscriptValue(item, depth + 1);
              }
              return output;
            }
            return value;
          };
          const safeEntry: TranscriptEntry = (() => {
            switch (entry.kind) {
              case "thinking":
                return {
                  kind: entry.kind,
                  ts: entry.ts,
                  text: suppressTranscriptSource(entry.text, entry.delta === true),
                  ...(entry.delta === true ? { delta: true } : {}),
                  ...(entry.segmentId ? { segmentId: suppressTranscriptSource(entry.segmentId) } : {}),
                };
              case "user":
              case "stderr":
              case "system":
              case "stdout":
                return {
                  kind: entry.kind,
                  ts: entry.ts,
                  text: suppressTranscriptSource(entry.text),
                };
              case "result":
                return {
                  kind: entry.kind,
                  ts: entry.ts,
                  text: suppressTranscriptSource(entry.text),
                  inputTokens: entry.inputTokens,
                  outputTokens: entry.outputTokens,
                  cachedTokens: entry.cachedTokens,
                  costUsd: entry.costUsd,
                  subtype: suppressTranscriptSource(entry.subtype),
                  isError: entry.isError,
                  errors: entry.errors.slice(0, 100).map((message) => suppressTranscriptSource(message)),
                };
              case "tool_result":
                return {
                  kind: entry.kind,
                  ts: entry.ts,
                  content: suppressTranscriptSource(entry.content),
                  ...(entry.toolName ? { toolName: suppressTranscriptSource(entry.toolName) } : {}),
                  toolUseId: suppressTranscriptSource(entry.toolUseId),
                  isError: entry.isError,
                };
              case "tool_call":
                {
                  const rawInput = asRecord(entry.input);
                  const normalizedToolName = entry.name.trim().toLowerCase().replace(/[\s_-]+/g, "");
                  const durableImage = normalizedToolName === "imageview" && typeof rawInput?.path === "string"
                    ? durableTranscriptImages.get(rawInput.path)
                    : null;
                  const durableInput = durableImage && rawInput
                    ? {
                      ...rawInput,
                      path: durableImage.contentPath,
                      displayName: durableImage.displayName,
                    }
                    : entry.input;
                  return {
                    kind: entry.kind,
                    ts: entry.ts,
                    name: suppressTranscriptSource(entry.name),
                    input: suppressStructuredTranscriptValue(durableInput),
                    ...(entry.toolUseId ? { toolUseId: suppressTranscriptSource(entry.toolUseId) } : {}),
                  };
                }
              case "todo_list":
                return {
                  kind: entry.kind,
                  ts: entry.ts,
                  ...(entry.todoListId ? { todoListId: suppressTranscriptSource(entry.todoListId) } : {}),
                  items: entry.items.slice(0, 100).map((item) => ({
                    text: suppressTranscriptSource(item.text),
                    status: item.status,
                  })),
                };
              case "init":
                return {
                  kind: entry.kind,
                  ts: entry.ts,
                  model: suppressTranscriptSource(entry.model),
                  sessionId: suppressTranscriptSource(entry.sessionId),
                };
              default:
                return {
                  kind: "system",
                  ts: new Date().toISOString(),
                  text: "Unsupported runtime transcript entry omitted",
                };
            }
          })();
          const empty = ("text" in safeEntry && typeof safeEntry.text === "string" && !safeEntry.text.length)
            || (safeEntry.kind === "tool_result" && !safeEntry.content.length);
          const suppressVisibleEntry = empty || shouldSuppressChatTranscriptEntry(entry, resultSentinel);
          if (safeEntry.kind === "result") {
            const text = partialBodyFromRawAssistantText(safeEntry.text, resultSentinel);
            if (text) await maybeEmitObservedTranscriptEntry(input.onObservedTranscriptEntry, { ...safeEntry, text });
          } else if (!suppressVisibleEntry) {
            await maybeEmitObservedTranscriptEntry(input.onObservedTranscriptEntry, safeEntry);
          }
          if (isStopped()) return;
          if (!suppressVisibleEntry) {
            await maybeEmitTranscriptEntry(input.onTranscriptEntry, safeEntry);
            if (isStopped()) return;
            await chatRunsSvc.appendTranscriptEntry(chatRun, safeEntry);
          }
          if (entry.kind === "tool_result") {
            await maybeEmitAssistantState(input.onAssistantState, "streaming");
            if (isStopped()) return;
          }
        }
      };

      const processStdoutLine = async (line: string) => {
        if (isStopped() || !parser || !line.trim()) return;
        await processTranscriptEntries(parser(line, new Date().toISOString()));
      };

      const flushStdoutChunk = async (chunk: string, finalize = false) => {
        if (isStopped()) return;
        const combined = `${stdoutLineBuffer}${chunk}`;
        const lines = combined.split(/\r?\n/);
        stdoutLineBuffer = lines.pop() ?? "";
        for (const line of lines) {
          if (isStopped()) return;
          await processStdoutLine(line);
        }
        if (!isStopped() && finalize && stdoutLineBuffer.trim()) {
          const trailing = stdoutLineBuffer;
          stdoutLineBuffer = "";
          await processStdoutLine(trailing);
        }
      };

      if (isStopped()) return finalizeStoppedReply();
      await guardActiveRun(() => maybeEmitAssistantState(input.onAssistantState, "streaming"));
      if (isStopped()) return finalizeStoppedReply();

      const { chatAttachments, media } = await guardActiveRun(() => {
        const chatAttachments = input.messages
          .slice(-12)
          .flatMap((message) => message.attachments)
          .map((attachment) => {
            const reference = preparedAttachments.references.get(attachment.id);
            return reference ? { attachmentId: attachment.id, ...reference } : null;
          })
          .filter((attachment): attachment is { attachmentId: string } & ChatAttachmentPromptReference =>
            attachment !== null,
          );
        return {
          chatAttachments,
          media: preparedAttachments.media,
        };
      });

      const sessionId = input.resumeRunId ? chatRun.sessionIdBefore ?? null : null;
      const sessionParams = input.resumeRunId ? recoveredChatRun?.sessionParamsBeforeJson ?? null : null;
      const createAuthToken = (type: string) =>
        createLocalAgentJwt(runtimeAgentId, input.conversation.orgId, type, runId) ?? undefined;

      const onLog: AgentRuntimeExecutionContext["onLog"] = async (stream, chunk) => {
        if (isStopped() || stream !== "stdout") return;
        if (chunk.startsWith("[rudder]")) {
          await processTranscriptEntries([{
            kind: "stdout",
            ts: new Date().toISOString(),
            text: chunk,
          }]);
          return;
        }
        await flushStdoutChunk(chunk);
      };

      const executionContext = (chatPrompt: string, repair: boolean): AgentRuntimeExecutionContext => {
        // Repair uses only the primary model, with a fresh session and no
        // attachments, control lease, or user-facing log and metadata callbacks.
        const attemptConfig = repair ? projectPrimaryRuntimeConfig(config, runtimeAgentType) : config;
        return {
          runId,
          agent: stubAgent({
            orgId: input.conversation.orgId,
            agentRuntimeType: runtimeAgentType,
            agentRuntimeConfig: attemptConfig,
            sourceLabel: runtimeSource.descriptor.sourceLabel,
            sourceId: runtimeAgentId,
          }),
          runtime: {
            sessionId: repair ? null : sessionId,
            sessionParams: repair ? null : sessionParams,
            sessionDisplayId: repair ? null : sessionId,
            taskKey: null,
          },
          config: attemptConfig,
          context: {
            chatPrompt,
            chatConversationId: input.conversation.id,
            chatMode: true,
            ...(repair ? { rudderChatResultRepair: true } : {}),
            rudderChatInlineVisualProtocolVersion: 1,
            rudderScene,
            rudderWorkspace,
            rudderWorkspaces,
            rudderStartupContext,
            rudderStartupContextMetrics,
            ...(!repair && chatAttachments.length > 0 ? { chatAttachments } : {}),
            ...(rudderRuntimeServiceIntents ? { rudderRuntimeServiceIntents } : {}),
            ...(linkedProjectId ? { projectId: linkedProjectId } : {}),
            ...(linkedGoalId ? { goalId: linkedGoalId } : {}),
            ...(linkedIssueIds[0] ? { issueId: linkedIssueIds[0] } : {}),
            ...(linkedIssueIds.length > 0 ? { issueIds: linkedIssueIds } : {}),
          },
          ...(!repair && media.length > 0 ? { media } : {}),
          onMeta: async (meta) => {
            if (isStopped()) return;
            await chatRunsSvc.appendAdapterInvoke(chatRun, repair ? {
              ...meta,
              commandNotes: [...(meta.commandNotes ?? []), "internal chat result sentinel repair"],
              context: { ...(meta.context ?? {}), rudderChatResultRepair: true },
            } : meta, runtimeSource.runtimeSkills);
            if (repair || isStopped()) return;
            await input.onInvocationMeta?.({ ...meta, loadedSkills: runtimeSource.runtimeSkills });
          },
          authToken: adapter.supportsLocalAgentJwt ? createAuthToken(runtimeAgentType) : undefined,
          abortSignal: input.abortSignal,
          ...(repair ? {} : { controlCoordinator: input.controlCoordinator }),
          onLog: repair ? async () => undefined : onLog,
        };
      };

      const executeChatAdapter = async (chatPrompt: string) =>
        executeAdapterWithModelFallbacks(adapter, executionContext(chatPrompt, false), {
          resolveAdapter: (type) => isRustOwnedRuntime(type) ? null : findServerAdapter(type),
          createAuthToken,
          onAttemptStart: (_attempt, attemptAdapter) => {
            assertCompatibilityRuntime(attemptAdapter.type);
            parser = attemptAdapter.parseStdoutLine;
          },
        });

      const executeChatRepairAdapter = async (chatPrompt: string) => {
        assertCompatibilityRuntime(adapter.type);
        parser = adapter.parseStdoutLine;
        return adapter.execute(executionContext(chatPrompt, true));
      };

      const result = await guardActiveRun(() => executeChatAdapter(prompt));

      if (isStopped()) return finalizeStoppedReply();
      await guardActiveRun(() => flushStdoutChunk("", true));
      if (isStopped()) return finalizeStoppedReply();

      const networkSuspension = isAgentRuntimeNetworkSuspension(result.networkSuspension)
        ? result.networkSuspension
        : isAgentRuntimeNetworkSuspension(result.suspension)
          ? result.suspension
          : null;
      if (networkSuspension) {
        const partialBody = visiblePartialBody();
        await chatRunsSvc.markWaitingForNetwork(chatRun, networkSuspension);
        await input.onWaitingForNetwork?.(networkSuspension);
        return {
          outcome: "waiting_for_network",
          partialBody,
          replyingAgentId: runtimeAgentId,
          suspension: networkSuspension,
        };
      }
      const terminalVisibleDelta = `${inlineVisualStream.push(sentinelStream.finish())}${inlineVisualStream.finish()}`;
      await guardActiveRun(() => maybeEmitAssistantDelta(input.onAssistantDelta, terminalVisibleDelta));
      if (isStopped()) return finalizeStoppedReply();

      const rawResultText = resultText(result);
      const rawAssistantText = assistantTextAccumulator.fullText;
      const partialBody =
        redactRudderInlineVisualSources(partialBodyFromRawAssistantText(
          rawAssistantText,
          resultSentinel,
        )) ||
        (safeTrim(inlineVisualStream.visibleText) ?? "");
      const finalPartialBody =
        redactRudderInlineVisualSources(
          finalBodyFromRawAssistantText(rawResultText, resultSentinel)
          || finalBodyFromRawAssistantText(rawAssistantText, resultSentinel),
        );

      if (isStopped()) return finalizeStoppedReply();

      const finalError = async (
        message: string,
        errorCode: ChatRecoverableFailureCode,
        options: NonNullable<ConstructorParameters<typeof ChatAssistantStreamError>[3]> = {},
        diagnostics: Record<string, unknown> = {},
        attachments: ChatAssistantResult["generatedAttachments"] = [],
      ) => {
        await finalizeChatRun({
          status: errorCode === "chat_timed_out" ? "timed_out" : "failed",
          error: message,
          errorCode,
          resultJson: {
            outcome: "failed",
            recoverable: options.retryable ?? true,
            fallbackEnvelope: true,
            ...options,
            ...diagnostics,
            partialBody: finalPartialBody,
          },
        });
        return new ChatAssistantStreamError(message, finalPartialBody, attachments, {
          errorCode,
          partialBodyUserVisible: Boolean(finalPartialBody),
          ...options,
        });
      };
      if (result.timedOut) {
        throw await finalError("Chat request timed out", "chat_timed_out");
      }
      if ((result.exitCode ?? 0) !== 0 || result.errorMessage) {
        const hasModelOutputEvidence = Boolean(
          finalPartialBody
          || partialBody
          || rawResultText
          || rawAssistantText,
        );
        const rawProviderFailure = asRecord(result.resultJson?.providerFailure);
        const authProviderFailure = result.errorCode === "codex_provider_auth_required"
          && rawProviderFailure?.classification === "authentication"
          && rawProviderFailure.retryable === false
          ? {
            classification: "authentication",
            retryable: false,
            shortCircuited: rawProviderFailure.shortCircuited === true,
            reason: "codex_provider_auth_required",
            ...(typeof rawProviderFailure.readinessFingerprint === "string"
              ? { readinessFingerprint: rawProviderFailure.readinessFingerprint }
              : {}),
            ...(typeof rawProviderFailure.readinessState === "string"
              ? { readinessState: rawProviderFailure.readinessState }
              : {}),
          }
          : null;
        const errorCode: ChatRecoverableFailureCode = authProviderFailure
          ? "codex_provider_auth_required"
          : hasModelOutputEvidence
            ? "chat_adapter_failed"
            : "chat_runtime_boot_failed";
        const retryable = errorCode === "chat_adapter_failed";
        const adapterErrorMessage = redactChatInlineVisualDiagnosticText(
          result.errorMessage,
          "Chat adapter execution failed while handling private presentation data",
        );
        throw await finalError(adapterErrorMessage, errorCode, {
          retryable,
          failurePhase: retryable ? "model_generation" : "runtime_boot",
          action: retryable ? "retry" : "repair_runtime",
          ...(authProviderFailure ? { providerFailure: authProviderFailure } : {}),
        }, { exitCode: result.exitCode ?? null });
      }

      if (isStopped()) return finalizeStoppedReply();
      await guardActiveRun(() => maybeEmitAssistantState(input.onAssistantState, "finalizing"));
      if (isStopped()) return finalizeStoppedReply();

      const primaryText = resultText(result);
      const raw = primaryText || assistantTextAccumulator.fullText;
      const generatedAttachments = extractGeneratedAttachments(result);
      const inlineVisualArtifacts = extractCodexInlineVisualArtifacts(result);
      generatedAttachments.push(...inlineVisualArtifacts.attachments);
      const availableImageContentPaths = userImageContentPathsFromMessages(input.messages);
      const forbiddenAttachmentLocalPaths = [...preparedAttachments.references.values()]
        .map((reference) => reference.localPath)
        .filter((localPath): localPath is string => Boolean(localPath));
      const parseReply = (text: string) => parseCompletedAssistantReply(text, resultSentinel, {
        requireSentinel: true,
        allowedProposalImageContentPaths: availableImageContentPaths,
        forbiddenAttachmentLocalPaths,
      });
      const containsProtocol = (text: string) =>
        text.includes(resultSentinel) || text.includes("Rudder internal repair request:");
      let reply: ChatAssistantResult | null = null;
      let sentinelRepairAttempted = false;
      let sentinelRepairSucceeded = false;
      let repairResultUsage = null as typeof result.usage | null | undefined;
      try {
        reply = parseReply(raw);
      } catch (error) {
        const errorMessage = error instanceof Error ? error.message : "Chat adapter returned an invalid final reply";
        const errorCode: ChatRecoverableFailureCode = errorMessage.includes("without the required Rudder result sentinel")
          ? "chat_result_missing_sentinel"
          : "chat_result_malformed_json";
        if (errorCode === "chat_result_missing_sentinel" && primaryText) {
          if (!isStopped()) {
            sentinelRepairAttempted = true;
            const repairPrompt = buildMissingResultSentinelRepairPrompt({ resultSentinel, priorText: primaryText });
            const repairResult = await guardActiveRun(() => executeChatRepairAdapter(repairPrompt));
            if (isStopped()) return finalizeStoppedReply();
            repairResultUsage = repairResult.usage;
            if (!repairResult.timedOut && (repairResult.exitCode ?? 0) === 0 && !repairResult.errorMessage) {
              try {
                const repairedReply = parseReply(resultText(repairResult));
                if (!containsProtocol(repairedReply.body)) {
                  reply = repairedReply;
                  sentinelRepairSucceeded = true;
                }
              } catch {
                // An invalid repair may still fall back to the primary model's visible text.
              }
            }
          }
          const fallbackBody = reply ? null : safeTrim(resultText(result));
          if (fallbackBody && !containsProtocol(fallbackBody)) {
            reply = { kind: "message", body: fallbackBody, structuredPayload: null };
          }
        }

        if (!reply) {
          const repairErrorMessage = sentinelRepairAttempted
            ? "Chat adapter did not produce the required Rudder result sentinel after internal repair"
            : errorMessage;
          throw await finalError(
            repairErrorMessage,
            errorCode,
            { userMessage: recoverableFailureMessage(errorCode) },
            { errorCode, ...(sentinelRepairAttempted ? { sentinelRepairAttempted, sentinelRepairSucceeded } : {}) },
            generatedAttachments,
          );
        }
      }
      if (!reply) throw new Error("Chat adapter returned an invalid final reply");
      const runtimeNeutralInlineVisuals = reply.kind === "message"
        ? extractRudderInlineVisualArtifacts(reply.body, {
          reservedSlots: inlineVisualArtifacts.inlineVisuals.length,
        })
        : {
          body: redactRudderInlineVisualSources(reply.body),
          attachments: [],
          inlineVisualsV1: [],
        };
      reply.body = runtimeNeutralInlineVisuals.body;
      generatedAttachments.push(...runtimeNeutralInlineVisuals.attachments);
      const finalBody = reply.body;
      reply.replyingAgentId = runtimeAgentId;
      if (generatedAttachments.length > 0) {
        reply.generatedAttachments = generatedAttachments;
      }
      if (inlineVisualArtifacts.inlineVisuals.length > 0) {
        reply.inlineVisuals = inlineVisualArtifacts.inlineVisuals;
      }
      if (runtimeNeutralInlineVisuals.inlineVisualsV1.length > 0) {
        reply.inlineVisualsV1 = runtimeNeutralInlineVisuals.inlineVisualsV1;
      }

      const streamedBody = safeTrim(inlineVisualStream.visibleText) ?? "";
      if (!sentinelRepairSucceeded && finalBody && finalBody !== streamedBody) {
        if (isStopped()) return finalizeStoppedReply();
        await guardActiveRun(() => maybeEmitAssistantDelta(
          input.onAssistantDelta,
          stripRudderInlineVisualPlacements(finalBody),
        ));
        if (isStopped()) return finalizeStoppedReply();
      }

      if (isStopped()) return finalizeStoppedReply();
      await finalizeChatRun({
        status: "succeeded",
        resultJson: {
          outcome: "completed",
          kind: reply.kind,
          body: finalBody,
          generatedAttachmentCount: generatedAttachments.length,
          ...(sentinelRepairAttempted
            ? {
              sentinelRepairAttempted: true,
              sentinelRepairSucceeded,
              repairReason: "missing_result_sentinel",
            }
            : {}),
        },
        usageJson: combineChatUsage(result.usage, repairResultUsage),
      });

      if (isStopped()) return finalizeStoppedReply();
      return {
        outcome: "completed",
        reply,
        partialBody: finalBody,
        replyingAgentId: runtimeAgentId,
      };
    } catch (error) {
      if (isStopped()) return finalizeStoppedReply();
      await finalizeUnhandledRunFailure(error);
      if (error instanceof ChatAssistantStreamError) {
        throw error;
      }
      const partialBody = redactRudderInlineVisualSources(safeTrim(sentinelStream.visibleText) ?? "");
      throw new ChatAssistantStreamError(
        runtimeFailureMessage(error),
        partialBody,
        [],
        {
          errorCode: "chat_runtime_exception",
          partialBodyUserVisible: false,
        },
      );
    } finally {
      removeAbortListener?.();
      await cleanupPreparedAttachments?.().catch(() => undefined);
    }
  }

  return {
    enrichConversation,
    enrichConversations,
    getChatAssistantAvailability: async (conversation: ChatConversation) => {
      const target = Array.isArray(conversation.contextLinks) ? conversation : { ...conversation, contextLinks: [] };
      return availability(target, !nativeLocalChatOwnedByRust);
    },
    getDraftChatAssistantAvailability: async (input: {
      orgId: string;
      preferredAgentId: string | null;
      modelOverride?: string | null;
      effortOverride?: string | null;
      contextLinks?: Array<Pick<ChatContextLink, "entityType" | "entityId"> & Partial<ChatContextLink>>;
      planMode?: boolean;
    }) => {
      return availability({
        id: randomUUID(),
        orgId: input.orgId,
        preferredAgentId: input.preferredAgentId,
        modelOverride: input.modelOverride ?? null,
        effortOverride: input.effortOverride ?? null,
        primaryIssueId: null,
        contextLinks: (input.contextLinks ?? []) as ChatContextLink[],
        planMode: input.planMode ?? false,
      }, false);
    },
    generateChatAssistantReply: async (
      input: GenerateChatAssistantReplyInput,
    ): Promise<ChatAssistantResult> => {
      const result = await streamChatAssistantReply(input);
      if (result.outcome !== "completed") {
        throw new Error("Chat assistant reply was stopped before completion");
      }
      return result.reply;
    },
    streamChatAssistantReply,
  };
}
