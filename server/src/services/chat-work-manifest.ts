import {
  agents,
  assets,
  automations,
  chatAttachments,
  chatContextLinks,
  chatConversations,
  chatGenerationEvents,
  chatGenerations,
  chatMessages,
  chatWorkManifestItems,
  heartbeatRuns,
  issueComments,
  issues,
  organizationResources,
  projectResourceAttachments,
  type Db,
} from "@rudderhq/db";
import {
  chatInlineAnnotationsFromStructuredPayload,
  chatInlineVisualMappingsFromStructuredPayload,
  collectChatSubagentInspections,
  extractVisibleChatWorkTargets,
  isUuidLike,
  mergeChatSubagentSummaries,
  normalizeChatWorkExternalUrl,
  parseShortRef,
  preferChatWorkManifestCategory,
  rudderInlineVisualMappingsFromStructuredPayload,
  type ChatStreamTranscriptEntry,
  type ChatWorkManifestItem,
  type ChatWorkManifestResponse,
  type ChatWorkManifestSubagentSummary,
  type ChatWorkManifestTargetType,
} from "@rudderhq/shared";
import { and, asc, desc, eq, inArray, isNull, lte, ne, or, sql } from "drizzle-orm";
import {
  compareChatGenerationSelection,
  listDetachedChatTranscripts,
  selectChatTranscript,
  type ChatGenerationSelectionCandidate,
} from "./chat-transcript-persistence.js";

type ManifestCandidate = Omit<ChatWorkManifestItem, "id" | "createdAt" | "updatedAt"> & {
  status: "ready";
  sourceRole: NonNullable<ChatWorkManifestItem["sourceRole"]>;
};

function reference(candidate: ManifestCandidate, key: string) {
  const value = candidate.metadata?.[key];
  return typeof value === "string" ? value.trim() : "";
}

function referencedTitles(
  candidates: Iterable<ManifestCandidate>,
  type: "automation" | "chat_conversation",
) {
  const key = type === "automation" ? "automationId" : "conversationId";
  const targets = [...candidates].filter((candidate) => candidate.targetType === type);
  const ids = [...new Set(targets.map((target) => reference(target, key)).filter(isUuidLike))];
  return {
    ids,
    apply(rows: { id: string; title: string }[]) {
      const titles = new Map(rows.map((row) => [row.id, row.title]));
      for (const target of targets) {
        const title = titles.get(reference(target, key));
        if (title?.trim()) target.title = title;
      }
    },
  };
}

function artifactPath(metadata: Record<string, unknown>) {
  const path = typeof metadata.filePath === "string" ? metadata.filePath : "";
  return path.replace(/^\/+/, "").startsWith("artifacts/");
}

function normalizeIssueAlias(value: string) {
  return value.trim().toLowerCase();
}

type ResolvedManifestIssue = {
  id: string;
  identifier: string | null;
  title: string;
  status: string;
};

function resolvedIssueMetadata(
  issue: ResolvedManifestIssue,
  metadata: Record<string, unknown> | null,
  commentId?: string,
) {
  const issueRef = issue.identifier ?? issue.id;
  return {
    ...(metadata ?? {}),
    issueId: issue.id,
    issueIdentifier: issue.identifier,
    issueTitle: issue.title,
    ref: issueRef,
    issueStatus: issue.status,
    ...(commentId ? { commentId } : {}),
  };
}

function mergeCandidate(targets: Map<string, ManifestCandidate>, candidate: ManifestCandidate) {
  const current = targets.get(candidate.targetKey);
  if (!current || (
    current.category !== candidate.category
    && preferChatWorkManifestCategory(current.category, candidate.category) === candidate.category
  )) {
    targets.set(candidate.targetKey, candidate);
  }
}

const ACTIVE_GENERATION_STATUSES = new Set([
  "starting",
  "active",
  "running",
  "tool_busy",
  "closing",
  "stop_requested",
  "stopping",
]);

export function chatWorkManifestService(db: Db) {
  async function getConversationSubagents(
    conversation: { id: string; orgId: string },
  ): Promise<ChatWorkManifestResponse["subagents"]> {
    const messages = await db
      .select({
        id: chatMessages.id,
        runId: chatMessages.runId,
        status: chatMessages.status,
        structuredPayload: chatMessages.structuredPayload,
        createdAt: chatMessages.createdAt,
        senderLabel: agents.name,
      })
      .from(chatMessages)
      .leftJoin(agents, and(
        eq(chatMessages.replyingAgentId, agents.id),
        eq(agents.orgId, conversation.orgId),
      ))
      .where(and(
        eq(chatMessages.orgId, conversation.orgId),
        eq(chatMessages.conversationId, conversation.id),
        eq(chatMessages.role, "assistant"),
        isNull(chatMessages.supersededAt),
      ))
      .orderBy(asc(chatMessages.createdAt));
    if (messages.length === 0) {
      return { active: [], done: [], totalCount: 0 };
    }

    const messageIds = messages.map((message) => message.id);
    const detachedByMessageId = await listDetachedChatTranscripts(db, messages.map((message) => ({
      id: message.id,
      orgId: conversation.orgId,
    })));
    const eventRows = await db
      .select({
        messageId: chatGenerationEvents.assistantMessageId,
        generationId: chatGenerationEvents.generationId,
        generationSeq: chatGenerationEvents.generationSeq,
        payload: chatGenerationEvents.payload,
        eventRunId: chatGenerationEvents.runId,
        generationStatus: chatGenerations.status,
        generationStartedAt: chatGenerations.startedAt,
        generationCreatedAt: chatGenerations.createdAt,
        eventRecordedAt: chatGenerationEvents.recordedAt,
      })
      .from(chatGenerationEvents)
      .innerJoin(chatGenerations, eq(chatGenerationEvents.generationId, chatGenerations.id))
      .where(and(
        eq(chatGenerationEvents.orgId, conversation.orgId),
        eq(chatGenerations.orgId, conversation.orgId),
        eq(chatGenerations.conversationId, conversation.id),
        inArray(chatGenerationEvents.assistantMessageId, messageIds),
        eq(chatGenerationEvents.eventKind, "transcript"),
        or(
          isNull(chatGenerations.acceptedThroughSeq),
          lte(chatGenerationEvents.generationSeq, chatGenerations.acceptedThroughSeq),
        ),
      ))
      .orderBy(
        desc(chatGenerations.createdAt),
        desc(chatGenerationEvents.recordedAt),
        desc(chatGenerationEvents.generationSeq),
        desc(chatGenerationEvents.generationId),
        asc(chatGenerationEvents.generationSeq),
      );

    const nativeByMessageId = new Map<string, {
      selection: ChatGenerationSelectionCandidate;
      generationStatus: string;
      runId: string | null;
      entries: Array<{ generationSeq: number; entry: ChatStreamTranscriptEntry }>;
    }>();
    for (const row of eventRows) {
      if (!row.messageId) continue;
      const entry = row.payload.entry;
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
      let current = nativeByMessageId.get(row.messageId);
      if (!current || current.selection.generationId !== row.generationId) {
        if (current && !(compareChatGenerationSelection(row, current.selection) > 0)) continue;
        current = {
          selection: row,
          generationStatus: row.generationStatus,
          runId: row.eventRunId,
          entries: [],
        };
        nativeByMessageId.set(row.messageId, current);
      } else {
        if (compareChatGenerationSelection(row, current.selection) > 0) current.selection = row;
        current.runId = row.eventRunId ?? current.runId;
        current.generationStatus = row.generationStatus;
      }
      current.entries.push({ generationSeq: row.generationSeq, entry: entry as ChatStreamTranscriptEntry });
    }

    const summaries: ChatWorkManifestSubagentSummary[] = [];
    for (const message of messages) {
      const native = nativeByMessageId.get(message.id);
      const entries = selectChatTranscript({
        ledger: native?.entries.slice()
          .sort((left, right) => left.generationSeq - right.generationSeq)
          .map((item) => item.entry),
        detached: detachedByMessageId.get(message.id),
        legacyPayload: message.structuredPayload,
      });
      if (entries.length === 0) continue;
      const sourceActive = native
        ? ACTIVE_GENERATION_STATUSES.has(native.generationStatus)
        : message.status === "streaming";
      const sourceTerminalStatus = native && !sourceActive
        ? native.generationStatus === "completed"
          ? "completed" as const
          : "stopped" as const
        : null;
      for (const inspection of collectChatSubagentInspections(entries, {
        sourceMessageId: message.id,
        runId: message.runId ?? native?.runId ?? null,
        sourceActive,
        sourceTerminalStatus,
        senderLabel: message.senderLabel,
      })) {
        const { response: _response, entries: _entries, ...summary } = inspection;
        summaries.push(summary);
      }
    }

    const merged = mergeChatSubagentSummaries(summaries);
    const byRecentUpdate = (left: ChatWorkManifestSubagentSummary, right: ChatWorkManifestSubagentSummary) =>
      Date.parse(right.updatedAt) - Date.parse(left.updatedAt);
    const active = merged.filter((item) => item.state === "active").sort(byRecentUpdate);
    const done = merged.filter((item) => item.state === "done").sort(byRecentUpdate);
    return { active, done, totalCount: active.length + done.length };
  }

  async function linkedProjectId(orgId: string, conversationId: string) {
    return db
      .select({ entityId: chatContextLinks.entityId })
      .from(chatContextLinks)
      .where(and(
        eq(chatContextLinks.orgId, orgId),
        eq(chatContextLinks.conversationId, conversationId),
        eq(chatContextLinks.entityType, "project"),
      ))
      .then((links) => links[0]?.entityId ?? null);
  }

  async function reconcileConversation(conversationId: string) {
    const conversation = await db
      .select()
      .from(chatConversations)
      .where(eq(chatConversations.id, conversationId))
      .then((rows) => rows[0] ?? null);
    if (!conversation) return;

    const projectId = await linkedProjectId(conversation.orgId, conversationId);
    const scope = { orgId: conversation.orgId, conversationId, projectId, status: "ready" as const };
    const messages = await db
      .select()
      .from(chatMessages)
      .where(and(
        eq(chatMessages.orgId, conversation.orgId),
        eq(chatMessages.conversationId, conversationId),
        isNull(chatMessages.supersededAt),
        inArray(chatMessages.role, ["user", "assistant"]),
      ));
    const visibleMessages = messages.filter((message) =>
      message.role === "user" || message.status === "completed",
    );
    const messageIds = visibleMessages.map((message) => message.id);
    const visibleMessagesById = new Map(visibleMessages.map((message) => [message.id, message]));
    const attachmentRows = messageIds.length === 0 ? [] : await db
      .select({
        messageId: chatAttachments.messageId,
        attachmentId: chatAttachments.id,
        assetId: assets.id,
        originalFilename: assets.originalFilename,
        contentType: assets.contentType,
        byteSize: assets.byteSize,
        sha256: assets.sha256,
        createdByAgentId: assets.createdByAgentId,
        createdByUserId: assets.createdByUserId,
      })
      .from(chatAttachments)
      .innerJoin(assets, eq(chatAttachments.assetId, assets.id))
      .where(and(
        eq(chatAttachments.orgId, conversation.orgId),
        eq(chatAttachments.conversationId, conversationId),
        inArray(chatAttachments.messageId, messageIds),
      ));
    const attachmentsByMessage = new Map<string, typeof attachmentRows>();
    for (const attachment of attachmentRows) {
      const list = attachmentsByMessage.get(attachment.messageId) ?? [];
      list.push(attachment);
      attachmentsByMessage.set(attachment.messageId, list);
    }
    const inlineVisualTargetKeys = new Set<string>();
    for (const message of visibleMessages) {
      const messageAttachments = attachmentsByMessage.get(message.id) ?? [];
      const mappings = [
        ...chatInlineVisualMappingsFromStructuredPayload(message.structuredPayload),
        ...rudderInlineVisualMappingsFromStructuredPayload(message.structuredPayload),
      ];
      for (const mapping of mappings) {
        if (mapping.status !== "ready") continue;
        const attachment = messageAttachments.find((candidate) =>
          candidate.attachmentId === mapping.attachmentId
          && candidate.originalFilename === mapping.file
          && Boolean(candidate.createdByAgentId)
          && !candidate.createdByUserId
          && ("version" in mapping
            ? candidate.contentType === mapping.contentType
              && candidate.byteSize === mapping.byteSize
              && candidate.sha256.toLowerCase() === mapping.sha256
            : candidate.contentType === "text/html"
              && candidate.byteSize > 0 && candidate.byteSize <= 2 * 1024 * 1024)
        );
        if (attachment) inlineVisualTargetKeys.add(`asset:${attachment.assetId}`);
      }
    }

    const candidates = new Map<string, ManifestCandidate>();
    const primaryIssueAliases = new Set<string>();
    if (conversation.primaryIssueId) {
      const issue = await db
        .select({
          id: issues.id,
          identifier: issues.identifier,
          title: issues.title,
          status: issues.status,
          createdByAgentId: issues.createdByAgentId,
          createdByUserId: issues.createdByUserId,
        })
        .from(issues)
        .where(and(
          eq(issues.id, conversation.primaryIssueId),
          eq(issues.orgId, conversation.orgId),
        ))
        .then((rows) => rows[0] ?? null);
      if (issue) {
        primaryIssueAliases.add(normalizeIssueAlias(issue.id));
        if (issue.identifier) primaryIssueAliases.add(normalizeIssueAlias(issue.identifier));
        const issueContextLink = await db
          .select({ metadata: chatContextLinks.metadata })
          .from(chatContextLinks)
          .where(and(
            eq(chatContextLinks.orgId, conversation.orgId),
            eq(chatContextLinks.conversationId, conversationId),
            eq(chatContextLinks.entityType, "issue"),
            eq(chatContextLinks.entityId, issue.id),
          ))
          .then((rows) => rows[0] ?? null);
        const rawSourceMessageId = issueContextLink?.metadata?.sourceMessageId;
        const sourceMessage = typeof rawSourceMessageId === "string"
          ? visibleMessagesById.get(rawSourceMessageId) ?? null
          : null;
        const issueRef = issue.identifier ?? issue.id;
        mergeCandidate(candidates, {
          ...scope,
          messageId: sourceMessage?.id ?? null,
          runId: sourceMessage?.runId ?? null,
          category: "reference",
          targetType: "issue",
          targetKey: `issue:${issue.id}`,
          title: `${issueRef} · ${issue.title}`,
          url: null,
          sourceRole: sourceMessage?.role === "user" ? "user" : "assistant",
          createdByAgentId: issue.createdByAgentId,
          createdByUserId: issue.createdByUserId,
          metadata: resolvedIssueMetadata(issue, null),
        });
      }
    }
    for (const message of visibleMessages) {
      const role = message.role as "user" | "assistant";
      const messageScope = { ...scope, messageId: message.id, runId: message.runId, sourceRole: role };
      const annotationAttachmentIds = new Set(
        chatInlineAnnotationsFromStructuredPayload(message.structuredPayload)
          .flatMap((annotation) => annotation.attachmentIds),
      );
      for (const target of extractVisibleChatWorkTargets(message.body)) {
        const output = role === "assistant" && Boolean(message.runId) &&
          (target.targetType === "library_entry" || target.targetType === "library_file") &&
          artifactPath(target.metadata);
        const rudderReference = target.targetType === "issue" ||
          target.targetType === "issue_comment" ||
          target.targetType === "automation" ||
          target.targetType === "chat_conversation";
        const targetIssueId = typeof target.metadata.issueId === "string" ? target.metadata.issueId : null;
        const targetKey = target.targetType === "issue" && targetIssueId &&
          primaryIssueAliases.has(normalizeIssueAlias(targetIssueId))
          ? `issue:${conversation.primaryIssueId}`
          : target.targetKey;
        mergeCandidate(candidates, {
          ...messageScope,
          category: output ? "output" : rudderReference ? "reference" : role === "user" ? "source" : "reference",
          targetType: target.targetType,
          targetKey,
          title: target.title,
          url: target.url,
          createdByAgentId: role === "assistant" ? message.replyingAgentId : null,
          createdByUserId: role === "user" ? conversation.createdByUserId : null,
          metadata: target.metadata,
        });
      }
      for (const attachment of attachmentsByMessage.get(message.id) ?? []) {
        if (annotationAttachmentIds.has(attachment.attachmentId)) continue;
        if (inlineVisualTargetKeys.has(`asset:${attachment.assetId}`)) continue;
        const output = role === "assistant" && Boolean(attachment.createdByAgentId);
        mergeCandidate(candidates, {
          ...messageScope,
          category: output ? "output" : "source",
          targetType: "attachment",
          targetKey: `asset:${attachment.assetId}`,
          title: attachment.originalFilename ?? "Attachment",
          url: null,
          createdByAgentId: attachment.createdByAgentId,
          createdByUserId: attachment.createdByUserId,
          metadata: { assetId: attachment.assetId, contentType: attachment.contentType },
        });
      }
    }

    const issueTargets = [...candidates.values()]
      .filter(({ targetType }) => targetType === "issue" || targetType === "issue_comment");
    const referencedIssueAliases = [...new Set(
      issueTargets.map((candidate) => reference(candidate, "issueId")).filter(Boolean),
    )];
    const referencedIssueIds = referencedIssueAliases.filter((alias) => isUuidLike(alias));
    const referencedIssueIdentifiers = referencedIssueAliases
      .filter((alias) => !isUuidLike(alias))
      .map((alias) => alias.toUpperCase());
    const issueSelection = {
      id: issues.id,
      identifier: issues.identifier,
      title: issues.title,
      status: issues.status,
    };
    function referencedIssues(column: typeof issues.id | typeof issues.identifier, aliases: string[]) {
      if (aliases.length === 0) return Promise.resolve([]);
      return db.select(issueSelection).from(issues).where(and(
        eq(issues.orgId, conversation.orgId),
        inArray(column, aliases),
      ));
    }
    const [referencedIssuesById, referencedIssuesByIdentifier] = await Promise.all([
      referencedIssues(issues.id, referencedIssueIds),
      referencedIssues(issues.identifier, referencedIssueIdentifiers),
    ]);
    const issueByAlias = new Map<string, ResolvedManifestIssue>();
    for (const issue of [...referencedIssuesById, ...referencedIssuesByIdentifier]) {
      issueByAlias.set(normalizeIssueAlias(issue.id), issue);
      if (issue.identifier) issueByAlias.set(normalizeIssueAlias(issue.identifier), issue);
    }

    const issueFor = (candidate: ManifestCandidate) =>
      issueByAlias.get(normalizeIssueAlias(reference(candidate, "issueId")));
    const exactCommentIds = new Set<string>();
    const shortCommentPrefixes = new Set<string>();
    const candidateIssueIds = new Set<string>();
    for (const candidate of issueTargets) {
      if (candidate.targetType !== "issue_comment") continue;
      const commentRef = reference(candidate, "commentId");
      if (isUuidLike(commentRef)) exactCommentIds.add(commentRef);
      const shortRef = parseShortRef(commentRef);
      if (shortRef?.kind === "issue_comment" && shortRef.prefix) shortCommentPrefixes.add(shortRef.prefix);
      const issue = issueFor(candidate);
      if (issue?.id) candidateIssueIds.add(issue.id);
    }
    const commentReferenceConditions = [
      ...(exactCommentIds.size > 0 ? [inArray(issueComments.id, [...exactCommentIds])] : []),
      ...[...shortCommentPrefixes].map((prefix) =>
        sql<boolean>`lower(replace(cast(${issueComments.id} as text), '-', '')) like ${`${prefix}%`}`
      ),
    ];
    const referencedComments = candidateIssueIds.size > 0 && commentReferenceConditions.length > 0
      ? await db
        .select({ id: issueComments.id, issueId: issueComments.issueId })
        .from(issueComments)
        .where(and(
          eq(issueComments.orgId, conversation.orgId),
          inArray(issueComments.issueId, [...candidateIssueIds]),
          isNull(issueComments.deletedAt),
          or(...commentReferenceConditions),
        ))
      : [];

    function resolveIssueTarget(candidate: ManifestCandidate): ManifestCandidate {
      if (candidate.targetType !== "issue" && candidate.targetType !== "issue_comment") return candidate;
      const issue = issueFor(candidate);
      if (!issue) return candidate;
      let commentId: string | undefined;
      if (candidate.targetType === "issue_comment") {
        const commentRef = reference(candidate, "commentId");
        const shortRef = parseShortRef(commentRef);
        const matches = referencedComments.filter((comment) =>
          comment.issueId === issue.id && (
            comment.id.toLowerCase() === commentRef.toLowerCase() ||
            (shortRef?.kind === "issue_comment" &&
              comment.id.replaceAll("-", "").toLowerCase().startsWith(shortRef.prefix))
          )
        );
        if (matches.length !== 1) return candidate;
        commentId = matches[0]!.id;
      }
      return {
        ...candidate,
        targetKey: commentId ? `issue-comment:${issue.id}:${commentId}` : `issue:${issue.id}`,
        title: `${issue.identifier ?? issue.id} · ${issue.title}`,
        metadata: resolvedIssueMetadata(issue, candidate.metadata, commentId),
      };
    }

    const unhydrated = [...candidates.values()];
    candidates.clear();
    for (const candidate of unhydrated) mergeCandidate(candidates, resolveIssueTarget(candidate));

    const automationTitles = referencedTitles(candidates.values(), "automation");
    if (automationTitles.ids.length > 0) {
      const referencedAutomations = await db
        .select({ id: automations.id, title: automations.title })
        .from(automations)
        .where(and(
          eq(automations.orgId, conversation.orgId),
          inArray(automations.id, automationTitles.ids),
        ));
      automationTitles.apply(referencedAutomations);
    }

    if (projectId) {
      const projectRuns = await db
        .select({ contextSnapshot: heartbeatRuns.contextSnapshot })
        .from(heartbeatRuns)
        .where(and(
          eq(heartbeatRuns.orgId, conversation.orgId),
          eq(heartbeatRuns.chatConversationId, conversationId),
        ));
      const projectWasEligible = projectRuns.some((run) => run.contextSnapshot?.projectId === projectId);
      if (projectWasEligible) {
        const resources = await db
          .select({
            id: organizationResources.id,
            name: organizationResources.name,
            kind: organizationResources.kind,
            sourceType: organizationResources.sourceType,
            locator: organizationResources.locator,
            description: organizationResources.description,
          })
          .from(projectResourceAttachments)
          .innerJoin(organizationResources, eq(projectResourceAttachments.resourceId, organizationResources.id))
          .where(and(
            eq(projectResourceAttachments.orgId, conversation.orgId),
            eq(projectResourceAttachments.projectId, projectId),
          ));
        for (const resource of resources) {
          mergeCandidate(candidates, {
            ...scope,
            messageId: null,
            runId: null,
            category: "source",
            targetType: "project_resource",
            targetKey: `project-resource:${resource.id}`,
            title: resource.name,
            url: normalizeChatWorkExternalUrl(resource.locator),
            sourceRole: "project",
            createdByAgentId: null,
            createdByUserId: null,
            metadata: {
              resourceId: resource.id,
              kind: resource.kind,
              sourceType: resource.sourceType,
              locator: resource.locator,
              description: resource.description,
            },
          });
        }
      }
    }

    const conversationTitles = referencedTitles(candidates.values(), "chat_conversation");
    if (conversationTitles.ids.length > 0) {
      const referencedConversations = await db
        .select({ id: chatConversations.id, title: chatConversations.title })
        .from(chatConversations)
        .where(and(
          eq(chatConversations.orgId, conversation.orgId),
          ne(chatConversations.conversationKind, "side_chat"),
          inArray(chatConversations.id, conversationTitles.ids),
        ));
      conversationTitles.apply(referencedConversations);
    }

    await db.transaction(async (tx) => {
      const existing = await tx
        .select()
        .from(chatWorkManifestItems)
        .where(and(
          eq(chatWorkManifestItems.orgId, conversation.orgId),
          eq(chatWorkManifestItems.conversationId, conversationId),
        ));
      const existingByKey = new Map(existing.map((row) => [row.targetKey, row]));
      for (const row of existing) {
        const candidate = candidates.get(row.targetKey);
        if (
          row.category === "output"
          && !inlineVisualTargetKeys.has(row.targetKey)
          && (!candidate || candidate.category !== "output")
        ) {
          candidates.set(row.targetKey, {
            orgId: row.orgId,
            conversationId: row.conversationId,
            projectId: row.projectId,
            messageId: row.messageId,
            runId: row.runId,
            category: "output",
            targetType: row.targetType as ChatWorkManifestTargetType,
            targetKey: row.targetKey,
            title: row.title,
            url: row.url,
            status: "ready",
            sourceRole: (row.sourceRole ?? "assistant") as "user" | "assistant" | "project",
            createdByAgentId: row.createdByAgentId,
            createdByUserId: row.createdByUserId,
            metadata: row.metadata,
          });
        }
      }
      const staleIds = existing
        .filter((row) => !candidates.has(row.targetKey))
        .map((row) => row.id);
      if (staleIds.length > 0) {
        await tx.delete(chatWorkManifestItems).where(inArray(chatWorkManifestItems.id, staleIds));
      }
      const now = new Date();
      for (const candidate of candidates.values()) {
        const row = existingByKey.get(candidate.targetKey);
        if (row) {
          await tx.update(chatWorkManifestItems).set({ ...candidate, updatedAt: now }).where(eq(chatWorkManifestItems.id, row.id));
        } else {
          await tx.insert(chatWorkManifestItems).values(candidate);
        }
      }
    });
  }

  async function getConversationManifest(conversationId: string): Promise<ChatWorkManifestResponse> {
    const conversation = await db
      .select({ id: chatConversations.id, orgId: chatConversations.orgId })
      .from(chatConversations)
      .where(eq(chatConversations.id, conversationId))
      .then((rows) => rows[0] ?? null);
    if (!conversation) {
      return {
        conversationId,
        totalCount: 0,
        outputs: [],
        sources: [],
        references: [],
        subagents: { active: [], done: [], totalCount: 0 },
        project: null,
      };
    }
    const rows = await db
      .select()
      .from(chatWorkManifestItems)
      .where(and(
        eq(chatWorkManifestItems.orgId, conversation.orgId),
        eq(chatWorkManifestItems.conversationId, conversationId),
      ))
      .orderBy(chatWorkManifestItems.createdAt);
    const current = rows.filter((row) => row.sourceRole !== "project");
    const projectId = await linkedProjectId(conversation.orgId, conversationId)
      ?? rows.find((row) => row.projectId)?.projectId ?? null;
    const projectTotal = projectId ? await db
      .select({ targetKey: chatWorkManifestItems.targetKey })
      .from(chatWorkManifestItems)
      .where(and(
        eq(chatWorkManifestItems.orgId, conversation.orgId),
        eq(chatWorkManifestItems.projectId, projectId),
      ))
      .then((projectRows) => new Set(projectRows.map((row) => row.targetKey)).size) : 0;
    const items = current as ChatWorkManifestItem[];
    const subagents = await getConversationSubagents(conversation);
    return {
      conversationId,
      totalCount: items.length,
      outputs: items.filter((item) => item.category === "output"),
      sources: items.filter((item) => item.category === "source"),
      references: items.filter((item) => item.category === "reference"),
      subagents,
      project: projectId ? { id: projectId, totalCount: projectTotal } : null,
    };
  }

  return { reconcileConversation, getConversationManifest };
}
