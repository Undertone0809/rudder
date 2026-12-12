import type { TranscriptEntry } from "@/agent-runtimes";
import { AgentIcon } from "@/components/AgentIconPicker";
import { AgentMenuLabel, AssigneeLabel } from "@/components/AssigneeLabel";
import { ChatRichReferences } from "@/components/chat-renderables/ChatRichReferences";
import {
  AnchoredResponseAnnotationMarkers,
  SentResponseAnnotationsCard,
} from "@/components/chat/ResponseAnnotations";
import { HoverTimestampLabel } from "@/components/HoverTimestamp";
import { InlineEntitySelector, type InlineEntityOption } from "@/components/InlineEntitySelector";
import { MarkdownBody, WebsiteLinkIcon, websiteUrlFromMarkdownHref, type MarkdownLinkClickHandler } from "@/components/MarkdownBody";
import { MarkdownEditor, type MarkdownEditorProps, type MarkdownEditorRef, type MentionOption } from "@/components/MarkdownEditor";
import { PriorityIcon } from "@/components/PriorityIcon";
import { RudderEntityPreview } from "@/components/RudderEntityPreview";
import { SkillReferenceToken, type MarkdownSkillReferencePreview } from "@/components/SkillReferenceToken";
import { StatusBadge } from "@/components/StatusBadge";
import { TextDots } from "@/components/TextDots";
import { RunTranscriptView, type TranscriptAgentDirectoryEntry, type TranscriptAgentInspection, type TranscriptSkillTarget } from "@/components/transcript/RunTranscriptView";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger
} from "@/components/ui/dropdown-menu";
import { Skeleton } from "@/components/ui/skeleton";
import { Textarea } from "@/components/ui/textarea";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";
import { type ChatStreamDraftState } from "@/context/ChatGenerationContext";
import { useMarkdownMentions } from "@/context/MarkdownMentionsContext";
import { useOptionalSidePanel } from "@/context/SidePanelContext";
import { useResolvedIssueMention } from "@/hooks/useResolvedIssueMention";
import {
  assigneeValueFromSelection,
  currentUserAssigneeOption,
  formatAssigneeUserLabel,
  parseAssigneeValue,
} from "@/lib/assignees";
import {
  readChatAskUserDraft,
  saveChatAskUserDraft,
  type ChatAskUserDraft
} from "@/lib/chat-draft-storage";
import {
  formatChatProcessDuration,
  lastTranscriptAtMs
} from "@/lib/chat-process-duration";
import {
  CHAT_ANNOTATION_BLOCK_ATTRIBUTE,
  CHAT_ANNOTATION_SOURCE_ATTRIBUTE,
} from "@/lib/chat-response-annotation-selection";
import { mergeNativeSteerTranscriptEntries } from "@/lib/chat-stream-state";
import {
  clearIssueProposalPanelContent,
  publishIssueProposalPanelContent,
} from "@/lib/issue-proposal-side-panel-registry";
import { mentionChipInlineStyle, mentionChipNavigationPath, parseMentionChipHref, stripMentionChipLabelPrefix, type ParsedMentionChip } from "@/lib/mention-chips";
import { applyOrganizationPrefix, extractOrganizationPrefixFromPath } from "@/lib/organization-routes";
import { Link } from "@/lib/router";
import { sidePanelTargetKey, type SidePanelTarget } from "@/lib/side-panel-targets";
import {
  formatSkillReferenceDisplayLabel,
  parseSkillReference,
  resolveSkillReferenceOpenHref,
} from "@/lib/skill-reference";
import { statusBadge, statusBadgeDefault } from "@/lib/status-colors";
import { agentUrl, cn, relativeTime } from "@/lib/utils";
import {
  ChatComposerFileDropOverlay,
  useChatComposerFileDrop,
} from "@/pages/Chat.file-drop";
import {
  ISSUE_PRIORITIES,
  ISSUE_STATUSES,
  chatInlineAnnotationsFromStructuredPayload,
  chatInlineVisualMappingsFromStructuredPayload,
  rudderInlineVisualMappingsFromStructuredPayload,
  type Agent,
  type ChatAskUserQuestion,
  type ChatAskUserRequest,
  type ChatConversation,
  type ChatInlineAnnotation,
  type ChatInlineAnnotationInput,
  type ChatMessage,
  type ChatOperationProposalDecisionAction
} from "@rudderhq/shared";
import {
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Copy,
  GitFork,
  Lightbulb,
  Loader2,
  Maximize2,
  Minimize2,
  Paperclip,
  Pencil,
  RefreshCcw,
  Repeat,
  Sparkles
} from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ClipboardEvent as ReactClipboardEvent, type MouseEvent as ReactMouseEvent, type ReactNode, type RefObject } from "react";
import { ChatFailedMessageActions } from "./Chat.failed-message-actions";
import { chatForkSystemMessageParts, readStructuredPayloadString, sideChatStartedSystemMessageParts } from "./Chat.message-system-parts";
import { ApprovalAction, AskUserAnswerRecord, AskUserAnswerValue, ChatAttachmentList, PendingAttachmentPreview, approvalNeedsAction, askUserQuestionTitle, askUserRequestFromMessage, assistantStateLabel, canContinueInterruptedChatMessage, canRetryFailedChatMessage, displayedChatMessageState, formatAskUserAnswerMessage, issueProposalFromMessage, issueProposalPrincipalLabel, operationProposalDecisionNoteFromMessage, operationProposalFromMessage, operationProposalStatusFromMessage, pendingAttachmentKey, proposalReviewBannerCopy, proposalReviewStatus, recoverableFailureFromMessage, shouldHideSteerFallbackAssistantBubble, statusChipClassName, visibleInterruptedChatMessageBody } from "./Chat.parts";
import { ChatInlineVisualContent } from "./ChatInlineVisual";

export { readStructuredPayloadString } from "./Chat.message-system-parts";

export function ChatAssistantAttributionRow({
  replyingAgentId,
  conversation,
  agents,
}: {
  replyingAgentId: string | null;
  conversation: ChatConversation;
  agents: Agent[] | undefined;
}) {
  const effectiveReplyingAgentId = replyingAgentId
    ?? conversation.chatRuntime?.runtimeAgentId
    ?? conversation.preferredAgentId
    ?? null;
  const agent = effectiveReplyingAgentId
    ? agents?.find((a) => a.id === effectiveReplyingAgentId)
    : null;
  const fallbackLabel = effectiveReplyingAgentId
    ? conversation.chatRuntime?.sourceLabel ?? "Unknown agent"
    : "Assistant";
  const label = agent?.name ?? fallbackLabel;
  const content = (
    <>
      {agent || effectiveReplyingAgentId ? (
        <AgentIcon
          icon={agent?.icon}
          role={agent?.role}
          fallbackSeed={agent?.id ?? effectiveReplyingAgentId}
          className="h-8 w-8 shrink-0"
        />
      ) : (
        <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full border border-border/70 bg-muted/90 text-foreground shadow-sm">
          <Sparkles className="h-4 w-4 text-muted-foreground" />
        </span>
      )}
      <span className="text-sm font-semibold tracking-tight text-foreground">{label}</span>
    </>
  );

  return (
    <div className="mb-2 flex items-center gap-2.5">
      {agent ? (
        <Link
          to={agentUrl(agent)}
          className="inline-flex items-center gap-2.5 rounded-[calc(var(--radius-sm)-1px)] pr-1 outline-none transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/45"
          aria-label={`Open ${label} agent detail`}
        >
          {content}
        </Link>
      ) : (
        content
      )}
    </div>
  );
}

type ProposalPrincipalDisplay =
  | { kind: "agent"; label: string; agent?: Agent | null }
  | { kind: "user"; label: string; userId?: string | null }
  | null;

type ProposalPrincipalRole = "assignee" | "reviewer";

const proposalPrincipalFieldKeys = {
  assignee: {
    agent: "assigneeAgentId",
    user: "assigneeUserId",
  },
  reviewer: {
    agent: "reviewerAgentId",
    user: "reviewerUserId",
  },
} as const;

export function issueProposalWithStatus(
  proposal: Record<string, unknown>,
  status: string,
) {
  const nextStatus = ISSUE_STATUSES.includes(status as (typeof ISSUE_STATUSES)[number])
    ? status
    : "todo";
  return {
    ...proposal,
    status: nextStatus,
  };
}

export function issueProposalWithPriority(
  proposal: Record<string, unknown>,
  priority: string,
) {
  const nextPriority = ISSUE_PRIORITIES.includes(priority as (typeof ISSUE_PRIORITIES)[number])
    ? priority
    : "medium";
  return {
    ...proposal,
    priority: nextPriority,
  };
}

export function issueProposalPrincipalSelectionValue(
  proposal: Record<string, unknown>,
  role: ProposalPrincipalRole,
) {
  const keys = proposalPrincipalFieldKeys[role];
  const rawAgentId = proposal[keys.agent];
  const agentId = typeof rawAgentId === "string" ? rawAgentId.trim() : "";
  if (agentId) return assigneeValueFromSelection({ assigneeAgentId: agentId });
  const rawUserId = proposal[keys.user];
  const userId = typeof rawUserId === "string" ? rawUserId.trim() : "";
  if (userId) return assigneeValueFromSelection({ assigneeUserId: userId });
  return "";
}

export function issueProposalWithPrincipalSelection(
  proposal: Record<string, unknown>,
  role: ProposalPrincipalRole,
  value: string,
) {
  const keys = proposalPrincipalFieldKeys[role];
  const selection = parseAssigneeValue(value);
  const next = {
    ...proposal,
    [keys.agent]: selection.assigneeAgentId,
    [keys.user]: selection.assigneeUserId,
  };
  if (role !== "assignee") return next;
  return {
    ...next,
    assigneeUnassignedReason:
      selection.assigneeAgentId || selection.assigneeUserId
        ? null
        : "Operator explicitly left this proposal unassigned.",
  };
}

export function chatIssueApprovalPayloadWithProposalOverride(
  payload: Record<string, unknown>,
  proposalOverride: Record<string, unknown>,
) {
  const proposedIssue =
    payload.proposedIssue && typeof payload.proposedIssue === "object" && !Array.isArray(payload.proposedIssue)
      ? (payload.proposedIssue as Record<string, unknown>)
      : {};
  return {
    ...payload,
    proposedIssue: {
      ...proposedIssue,
      ...proposalOverride,
    },
  };
}

function issueProposalPrincipalDisplay(
  proposal: Record<string, unknown>,
  role: ProposalPrincipalRole,
  agents: Agent[] | undefined,
  currentUserId?: string | null,
): ProposalPrincipalDisplay {
  const keys = proposalPrincipalFieldKeys[role];
  const rawAgentId = proposal[keys.agent];
  const agentId = typeof rawAgentId === "string" ? rawAgentId.trim() : "";
  if (agentId) {
    const agent = agents?.find((candidate) => candidate.id === agentId) ?? null;
    return {
      kind: "agent",
      label: agent?.name ?? (role === "assignee" ? "Unknown agent" : "Unknown reviewer"),
      agent,
    };
  }

  const rawUserId = proposal[keys.user];
  const userId = typeof rawUserId === "string" ? rawUserId.trim() : "";
  if (userId) {
    return {
      kind: "user",
      userId,
      label: formatAssigneeUserLabel(userId, currentUserId) ?? (role === "assignee" ? "Human assignee" : "Human reviewer"),
    };
  }

  return null;
}

function proposalPrincipalOptionDisplay(
  option: InlineEntityOption,
  role: ProposalPrincipalRole,
  agents: Agent[] | undefined,
  currentUserId?: string | null,
): ProposalPrincipalDisplay {
  const selection = parseAssigneeValue(option.id);
  if (selection.assigneeAgentId) {
    const agent = agents?.find((candidate) => candidate.id === selection.assigneeAgentId) ?? null;
    return {
      kind: "agent",
      label: agent?.name ?? option.label,
      agent,
    };
  }
  if (selection.assigneeUserId) {
    return {
      kind: "user",
      userId: selection.assigneeUserId,
      label: formatAssigneeUserLabel(selection.assigneeUserId, currentUserId) ?? option.label,
    };
  }
  return role === "assignee"
    ? { kind: "user", label: "No owner" }
    : { kind: "user", label: "No reviewer" };
}

function ProposalFactRow({
  label,
  children,
}: {
  label: string;
  children: ReactNode;
}) {
  return (
    <div className="grid min-h-9 grid-cols-[4.5rem_minmax(0,1fr)] items-center gap-3 border-b border-[color:var(--border-soft)] py-2 last:border-b-0">
      <div className="text-sm text-muted-foreground">{label}</div>
      <div className="flex min-w-0 justify-end text-sm font-medium text-foreground">{children}</div>
    </div>
  );
}

function ProposalPrincipalLabel({
  principal,
  currentUserAvatarUrl,
  currentUserId,
}: {
  principal: ProposalPrincipalDisplay;
  currentUserAvatarUrl?: string | null;
  currentUserId?: string | null;
}) {
  if (!principal) return <span className="text-muted-foreground">None</span>;
  if (principal.kind === "agent") {
    return (
      <AssigneeLabel
        kind="agent"
        label={principal.label}
        agentAvatarStyle="bare"
        agentIcon={principal.agent?.icon ?? null}
        agentRole={principal.agent?.role ?? null}
      />
    );
  }
  return (
    <AssigneeLabel
      kind="user"
      label={principal.label}
      avatarUrl={principal.userId === currentUserId ? currentUserAvatarUrl : null}
    />
  );
}

function ProposalPrincipalSelector({
  proposal,
  role,
  agents,
  currentUserId,
  currentUserAvatarUrl,
  onChange,
}: {
  proposal: Record<string, unknown>;
  role: ProposalPrincipalRole;
  agents: Agent[] | undefined;
  currentUserId?: string | null;
  currentUserAvatarUrl?: string | null;
  onChange: (nextProposal: Record<string, unknown>) => void;
}) {
  const value = issueProposalPrincipalSelectionValue(proposal, role);
  const currentUserOptions = useMemo(() => currentUserAssigneeOption(currentUserId), [currentUserId]);
  const options = useMemo<InlineEntityOption[]>(() => {
    const agentOptions = (agents ?? [])
      .filter((agent) => agent.status !== "terminated")
      .map((agent) => ({
        id: assigneeValueFromSelection({ assigneeAgentId: agent.id }),
        label: agent.name,
        searchText: `${agent.name} ${agent.role} ${agent.title ?? ""}`,
      }));
    const combined = [...currentUserOptions, ...agentOptions];
    if (value && !combined.some((option) => option.id === value)) {
      const currentDisplay = proposalPrincipalOptionDisplay(
        { id: value, label: role === "assignee" ? "Current owner" : "Current reviewer" },
        role,
        agents,
        currentUserId,
      );
      combined.unshift({
        id: value,
        label: currentDisplay?.label ?? (role === "assignee" ? "Current owner" : "Current reviewer"),
      });
    }
    return combined;
  }, [agents, currentUserId, currentUserOptions, role, value]);
  const noneLabel = role === "assignee" ? "No owner" : "No reviewer";

  return (
    <InlineEntitySelector
      value={value}
      options={options}
      placeholder={noneLabel}
      noneLabel={noneLabel}
      searchPlaceholder={role === "assignee" ? "Search owners..." : "Search reviewers..."}
      emptyMessage={role === "assignee" ? "No owners found." : "No reviewers found."}
      ariaLabel={role === "assignee" ? "Edit owner" : "Edit reviewer"}
      className="w-full max-w-full justify-end rounded-[var(--radius-sm)] border-transparent bg-transparent px-1.5 py-1 hover:border-border hover:bg-accent/50"
      contentClassName="min-w-64"
      onChange={(nextValue) => onChange(issueProposalWithPrincipalSelection(proposal, role, nextValue))}
      renderTriggerValue={(option) =>
        option ? (
          <ProposalPrincipalLabel
            principal={proposalPrincipalOptionDisplay(option, role, agents, currentUserId)}
            currentUserAvatarUrl={currentUserAvatarUrl}
            currentUserId={currentUserId}
          />
        ) : (
          <AssigneeLabel kind="unassigned" label={noneLabel} muted />
        )
      }
      renderOption={(option) => {
        if (!option.id) return <AssigneeLabel kind="unassigned" label={option.label} muted />;
        const selection = parseAssigneeValue(option.id);
        const agent = selection.assigneeAgentId
          ? (agents ?? []).find((candidate) => candidate.id === selection.assigneeAgentId) ?? null
          : null;
        if (agent) return <AgentMenuLabel agent={agent} />;
        return (
          <ProposalPrincipalLabel
            principal={proposalPrincipalOptionDisplay(option, role, agents, currentUserId)}
            currentUserAvatarUrl={currentUserAvatarUrl}
            currentUserId={currentUserId}
          />
        );
      }}
    />
  );
}

function ProposalStatusSelector({
  proposal,
  status,
  onChange,
}: {
  proposal: Record<string, unknown>;
  status: string;
  onChange: (nextProposal: Record<string, unknown>) => void;
}) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          aria-label="Edit status"
          className="rounded-[var(--radius-sm)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <StatusBadge status={status} />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-44">
        {ISSUE_STATUSES.map((option) => (
          <DropdownMenuItem
            key={option}
            className="justify-between gap-2"
            onClick={() => onChange(issueProposalWithStatus(proposal, option))}
          >
            <StatusBadge status={option} />
            {option === status ? (
              <span className="text-xs text-muted-foreground">Selected</span>
            ) : null}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

export function ProposalCard({
  conversation,
  message,
  agents,
  currentUserId,
  currentUserAvatarUrl,
  issueProposalOverride,
  onIssueProposalChange,
  decisionNote,
  onDecisionNoteChange,
  decisionNoteMentions,
  onDecisionNoteMentionQueryChange,
  onDecisionNoteInlineTokenClick,
  onApprovalAction,
  onResolveOperationProposal,
  onConvertToIssue,
  actionPending,
  skillReferences,
  onMarkdownLinkClick,
  issueCreatedMessage,
  presentation = "inline",
}: {
  conversation: ChatConversation;
  message: ChatMessage;
  agents: Agent[] | undefined;
  currentUserId?: string | null;
  currentUserAvatarUrl?: string | null;
  issueProposalOverride?: Record<string, unknown>;
  onIssueProposalChange?: (messageId: string, nextProposal: Record<string, unknown>) => void;
  decisionNote: string;
  onDecisionNoteChange: (value: string) => void;
  decisionNoteMentions: MentionOption[];
  onDecisionNoteMentionQueryChange: (query: string | null) => void;
  onDecisionNoteInlineTokenClick: MarkdownEditorProps["onInlineTokenClick"];
  onApprovalAction: (approvalId: string, action: ApprovalAction, messageId: string) => void;
  onResolveOperationProposal: (messageId: string, action: ChatOperationProposalDecisionAction, decisionNote: string) => void;
  onConvertToIssue: (message: ChatMessage) => void;
  actionPending: boolean;
  skillReferences: MarkdownSkillReferencePreview[];
  onMarkdownLinkClick?: MarkdownLinkClickHandler;
  issueCreatedMessage?: ChatMessage | null;
  presentation?: "inline" | "side-panel";
}) {
  const sidePanel = useOptionalSidePanel();
  const baseIssueProposal = message.kind === "issue_proposal" ? issueProposalFromMessage(message) : null;
  const issueProposal = baseIssueProposal ? (issueProposalOverride ?? baseIssueProposal) : null;
  const operationProposal = message.kind === "operation_proposal" ? operationProposalFromMessage(message) : null;
  const operationProposalStatus = message.kind === "operation_proposal"
    ? operationProposalStatusFromMessage(message)
    : null;
  const showApprovalActions = approvalNeedsAction(message.approval);
  const showOperationActions =
    message.kind === "operation_proposal" && !message.approval && operationProposalStatus === "pending";
  const canConvertDirectly = message.kind === "issue_proposal" && !message.approval && !conversation.primaryIssue;
  const reviewStatus = proposalReviewStatus(message);
  const reviewBanner = proposalReviewBannerCopy(reviewStatus);
  const showDecisionNote = showApprovalActions || showOperationActions;
  const showRevisionAction = message.approval?.status === "pending";
  const decisionNoteId = `proposal-review-note-${message.id}`;
  const proposalDetailsId = `proposal-details-${message.id}`;
  const resolvedDecisionNote = message.approval?.decisionNote ?? operationProposalDecisionNoteFromMessage(message);
  const showReviewControls = showDecisionNote || canConvertDirectly;
  const issueCreatedParts =
    reviewStatus === "approved" && issueCreatedMessage
      ? issueCreatedSystemMessageParts(issueCreatedMessage)
      : null;
  const showReviewOutcome = Boolean(issueCreatedParts || (!showDecisionNote && resolvedDecisionNote));
  const resolvedDecisionNoteLabel =
    reviewStatus === "revision_requested"
      ? "Requested changes"
      : reviewStatus === "approved"
        ? "Execution feedback"
        : "Decision note";
  const proposalAssigneeLabel = issueProposal ? issueProposalPrincipalLabel(issueProposal, "assignee", agents) : null;
  const proposalReviewerLabel = issueProposal ? issueProposalPrincipalLabel(issueProposal, "reviewer", agents) : null;
  const proposalAssigneeDisplay = issueProposal ? issueProposalPrincipalDisplay(issueProposal, "assignee", agents, currentUserId) : null;
  const proposalReviewerDisplay = issueProposal ? issueProposalPrincipalDisplay(issueProposal, "reviewer", agents, currentUserId) : null;
  const proposalIssueStatus =
    issueProposal && typeof issueProposal.status === "string" && issueProposal.status.trim()
      ? issueProposal.status.trim()
      : "todo";
  const proposalIssuePriority =
    issueProposal && typeof issueProposal.priority === "string" && issueProposal.priority.trim()
      ? issueProposal.priority.trim()
      : "medium";
  const proposalAssigneeUnassignedReason =
    issueProposal && typeof issueProposal.assigneeUnassignedReason === "string"
      ? issueProposal.assigneeUnassignedReason.trim() || null
      : null;
  const proposalDescription = issueProposal ? String(issueProposal.description) : "";
  const canEditIssueProposal = Boolean(issueProposal && (showApprovalActions || canConvertDirectly) && onIssueProposalChange);
  const [proposalDetailsExpanded, setProposalDetailsExpanded] = useState(false);
  const [proposalDetailsCanExpand, setProposalDetailsCanExpand] = useState(false);
  const proposalDetailsRef = useRef<HTMLDivElement | null>(null);
  const proposalKind = issueProposal ? "issue" : operationProposal ? "operation" : "default";
  const proposalKindLabel = issueProposal
    ? "Issue proposal"
    : operationProposal
      ? "Operation proposal"
      : "Proposal";

  useEffect(() => {
    setProposalDetailsExpanded(false);
  }, [message.id, proposalDescription]);

  useEffect(() => {
    const details = proposalDetailsRef.current;
    if (!details || !issueProposal) {
      setProposalDetailsCanExpand(false);
      return;
    }

    const updateCanExpand = () => {
      const computedStyle = window.getComputedStyle(details);
      const lineHeight = Number.parseFloat(computedStyle.lineHeight);
      const collapsedTenLineHeight = Number.isFinite(lineHeight) ? lineHeight * 10 : 240;
      setProposalDetailsCanExpand(details.scrollHeight > collapsedTenLineHeight + 1);
    };

    updateCanExpand();

    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(updateCanExpand);
    observer.observe(details);
    return () => observer.disconnect();
  }, [issueProposal, proposalDescription, proposalDetailsExpanded]);

  const proposalPanelTarget = useMemo(() => ({
    kind: "issue_proposal",
    conversationId: conversation.id,
    messageId: message.id,
    label: "Issue proposal",
  } satisfies SidePanelTarget), [conversation.id, message.id]);
  const proposalPanelKey = sidePanelTargetKey(proposalPanelTarget);
  const proposalPanelContent = useMemo(() => presentation === "inline" ? (
    <ProposalCard
      conversation={conversation}
      message={message}
      agents={agents}
      currentUserId={currentUserId}
      issueProposalOverride={issueProposalOverride}
      onIssueProposalChange={onIssueProposalChange}
      decisionNote={decisionNote}
      onDecisionNoteChange={onDecisionNoteChange}
      decisionNoteMentions={decisionNoteMentions}
      onDecisionNoteMentionQueryChange={onDecisionNoteMentionQueryChange}
      onDecisionNoteInlineTokenClick={onDecisionNoteInlineTokenClick}
      onApprovalAction={onApprovalAction}
      onResolveOperationProposal={onResolveOperationProposal}
      onConvertToIssue={onConvertToIssue}
      actionPending={actionPending}
      skillReferences={skillReferences}
      onMarkdownLinkClick={onMarkdownLinkClick}
      issueCreatedMessage={issueCreatedMessage}
      presentation="side-panel"
    />
  ) : null, [
    actionPending,
    agents,
    conversation,
    currentUserId,
    decisionNote,
    decisionNoteMentions,
    issueCreatedMessage,
    issueProposalOverride,
    message,
    onApprovalAction,
    onConvertToIssue,
    onDecisionNoteChange,
    onDecisionNoteInlineTokenClick,
    onDecisionNoteMentionQueryChange,
    onIssueProposalChange,
    onMarkdownLinkClick,
    onResolveOperationProposal,
    presentation,
    skillReferences,
  ]);
  useLayoutEffect(() => {
    if (presentation !== "inline" || !proposalPanelContent) return;
    publishIssueProposalPanelContent(proposalPanelKey, proposalPanelContent);
  }, [presentation, proposalPanelContent, proposalPanelKey]);
  useEffect(() => {
    if (presentation !== "inline") return;
    return () => clearIssueProposalPanelContent(proposalPanelKey);
  }, [presentation, proposalPanelKey]);
  const registeredProposalPanel = sidePanel?.tabs.find(
    (target) => sidePanelTargetKey(target) === proposalPanelKey,
  );
  const proposalPanelOpen = presentation === "inline" && Boolean(registeredProposalPanel);
  const proposalPanelActive = Boolean(
    proposalPanelOpen
    && sidePanel?.open
    && sidePanel.activeKey === proposalPanelKey,
  );

  const openIssueProposalPanel = useCallback(() => {
    if (proposalPanelActive) {
      sidePanel?.closeTarget(proposalPanelKey);
      return;
    }
    sidePanel?.openTarget(proposalPanelTarget);
  }, [proposalPanelActive, proposalPanelKey, proposalPanelTarget, sidePanel]);

  return (
    <div
      className={cn(
        "text-foreground",
        presentation === "side-panel" && "h-full min-h-0",
      )}
    >
      {presentation === "inline" ? (
        <ChatAssistantAttributionRow
          replyingAgentId={message.replyingAgentId ?? null}
          conversation={conversation}
          agents={agents}
        />
      ) : null}

      {presentation === "inline" && message.body.trim().length > 0 ? (
        <ChatLongMessageBody
          body={message.body}
          skillReferences={skillReferences}
          onMarkdownLinkClick={onMarkdownLinkClick}
          className="mt-4 max-w-[72ch] text-[15px] leading-7 text-foreground"
        />
      ) : null}

      {proposalPanelOpen ? (
        <button
          type="button"
          data-testid="proposal-review-compact"
          className="chat-proposal-compact mt-4 flex h-14 w-full max-w-[860px] items-center gap-3 rounded-[var(--radius-lg)] border border-[color:var(--border-soft)] bg-[color:var(--surface-elevated)] px-4 text-left text-muted-foreground shadow-[var(--shadow-sm)] transition-[border-color,background-color,color,box-shadow,transform] duration-200 hover:border-[color:var(--border-base)] hover:bg-[color:var(--surface-active)] hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
          onClick={openIssueProposalPanel}
          aria-expanded={proposalPanelActive}
          aria-label={
            proposalPanelActive
              ? "Close Issue proposal tab and restore card"
              : "Open Issue proposal in Side Panel"
          }
        >
          <Lightbulb className="h-4 w-4 shrink-0" aria-hidden="true" />
          <span className="min-w-0 flex-1 truncate text-sm font-medium">Issue proposal</span>
          {proposalPanelActive ? (
            <Minimize2 className="h-4 w-4 shrink-0" aria-hidden="true" />
          ) : (
            <Maximize2 className="h-4 w-4 shrink-0" aria-hidden="true" />
          )}
        </button>
      ) : (
      <div
        data-testid="proposal-review-block"
        data-status={reviewStatus ?? "default"}
        data-kind={proposalKind}
        data-active-surface={actionPending ? "proposal-action" : undefined}
        className={cn(
          "chat-review-block text-foreground transition-all duration-200",
          presentation === "side-panel"
            ? "chat-review-block--side-panel flex h-full min-h-0 max-w-none flex-col overflow-y-auto rounded-none border-0 shadow-none"
            : "chat-review-block--inline mt-4 max-w-[860px] rounded-[var(--radius-lg)]",
          actionPending && "chat-review-block--action-pending",
        )}
      >
        {presentation === "inline" ? (
          <div
            className={cn(
              "chat-review-docket-header grid border-b border-[color:var(--border-soft)]",
              reviewStatus ? "grid-cols-1 sm:grid-cols-[1fr_minmax(11rem,15rem)]" : "grid-cols-1",
            )}
          >
            <div className="flex min-w-0 items-center gap-3 px-5 py-4">
              <span className="h-6 w-1 rounded-full bg-[color:var(--accent-strong)]" aria-hidden="true" />
              <span className="truncate text-sm font-semibold leading-5 text-foreground">{proposalKindLabel}</span>
              {!reviewStatus && issueProposal && sidePanel ? (
                <button
                  type="button"
                  data-testid="proposal-review-open-side-panel"
                  aria-label="Open Issue proposal in Side Panel"
                  title="Open in Side Panel"
                  className="ml-auto inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-[var(--radius-sm)] text-muted-foreground transition-colors hover:bg-[color:var(--surface-active)] hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
                  onClick={openIssueProposalPanel}
                >
                  <Maximize2 className="h-4 w-4" aria-hidden="true" />
                </button>
              ) : null}
            </div>
            {reviewStatus ? (
              <div
                data-testid="proposal-review-status"
                className="relative z-[6] flex min-w-0 items-center justify-between gap-2 border-t border-[color:var(--border-soft)] px-5 py-4 sm:justify-end sm:border-t-0"
              >
                <StatusBadge status={reviewStatus} />
                {issueProposal && sidePanel ? (
                  <button
                    type="button"
                    data-testid="proposal-review-open-side-panel"
                    aria-label="Open Issue proposal in Side Panel"
                    title="Open in Side Panel"
                    className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-[var(--radius-sm)] text-muted-foreground transition-colors hover:bg-[color:var(--surface-active)] hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
                    onClick={openIssueProposalPanel}
                  >
                    <Maximize2 className="h-4 w-4" aria-hidden="true" />
                  </button>
                ) : null}
              </div>
            ) : null}
          </div>
        ) : null}

        <div className="px-5 py-5">
          <div className="min-w-0">
            {issueProposal ? (
              <>
                <div className="chat-review-summary-grid grid gap-5">
                  <div className="chat-review-summary-title flex min-w-0 items-start justify-between gap-3 border-b border-[color:var(--border-soft)] pb-5">
                    <div className="text-[26px] font-semibold leading-tight text-foreground">{String(issueProposal.title)}</div>
                    {presentation === "side-panel" && reviewStatus ? (
                      <span data-testid="proposal-review-status" className="shrink-0">
                        <StatusBadge status={reviewStatus} />
                      </span>
                    ) : null}
                  </div>
                  <div className="chat-review-fact-ledger">
                    <ProposalFactRow label="Priority">
                      <PriorityIcon
                        priority={proposalIssuePriority}
                        showLabel
                        onChange={canEditIssueProposal
                          ? (nextPriority) => onIssueProposalChange?.(
                              message.id,
                              issueProposalWithPriority(issueProposal, nextPriority),
                            )
                          : undefined}
                      />
                    </ProposalFactRow>
                    <ProposalFactRow label="Status">
                      {canEditIssueProposal ? (
                        <ProposalStatusSelector
                          proposal={issueProposal}
                          status={proposalIssueStatus}
                          onChange={(nextProposal) => onIssueProposalChange?.(message.id, nextProposal)}
                        />
                      ) : (
                        <span
                          className={cn(
                            "inline-flex shrink-0 items-center rounded-[calc(var(--radius-sm)-1px)] border px-2.5 py-1 text-xs font-medium whitespace-nowrap",
                            statusBadge[proposalIssueStatus] ?? statusBadgeDefault,
                          )}
                        >
                          {proposalIssueStatus.replace("_", " ")}
                        </span>
                      )}
                    </ProposalFactRow>
                    <ProposalFactRow label="Owner">
                      <div className="flex min-w-0 flex-col items-end gap-1 text-right">
                        {canEditIssueProposal ? (
                          <ProposalPrincipalSelector
                            proposal={issueProposal}
                            role="assignee"
                            agents={agents}
                            currentUserId={currentUserId}
                            currentUserAvatarUrl={currentUserAvatarUrl}
                            onChange={(nextProposal) => onIssueProposalChange?.(message.id, nextProposal)}
                          />
                        ) : (
                          <ProposalPrincipalLabel
                            principal={proposalAssigneeDisplay}
                            currentUserAvatarUrl={currentUserAvatarUrl}
                            currentUserId={currentUserId}
                          />
                        )}
                        {!proposalAssigneeDisplay && proposalAssigneeUnassignedReason ? (
                          <span className="max-w-full text-xs font-normal leading-5 text-muted-foreground">
                            Reason: {proposalAssigneeUnassignedReason}
                          </span>
                        ) : null}
                        {!proposalAssigneeDisplay && !proposalAssigneeUnassignedReason ? (
                          <span className="max-w-full text-xs font-normal leading-5 text-amber-700 dark:text-amber-300">
                            Owner decision missing
                          </span>
                        ) : null}
                      </div>
                    </ProposalFactRow>
                    <ProposalFactRow label="Reviewer">
                      {canEditIssueProposal ? (
                        <ProposalPrincipalSelector
                          proposal={issueProposal}
                          role="reviewer"
                          agents={agents}
                          currentUserId={currentUserId}
                          currentUserAvatarUrl={currentUserAvatarUrl}
                          onChange={(nextProposal) => onIssueProposalChange?.(message.id, nextProposal)}
                        />
                      ) : (
                        <ProposalPrincipalLabel
                          principal={proposalReviewerDisplay}
                          currentUserAvatarUrl={currentUserAvatarUrl}
                          currentUserId={currentUserId}
                        />
                      )}
                    </ProposalFactRow>
                  </div>
                </div>
                {proposalAssigneeLabel || proposalReviewerLabel ? (
                  <div className="sr-only">
                    {proposalAssigneeLabel ? <span>Assignee · {proposalAssigneeLabel}</span> : null}
                    {proposalReviewerLabel ? <span>Reviewer · {proposalReviewerLabel}</span> : null}
                  </div>
                ) : null}
              </>
            ) : operationProposal ? (
              <>
                <div className="text-base font-medium text-foreground">{String(operationProposal.summary)}</div>
                <div className="mt-1 text-xs font-medium text-muted-foreground">
                  Target · {String(operationProposal.targetType)}:{String(operationProposal.targetId)}
                </div>
              </>
            ) : null}
            {reviewBanner && (!issueProposal || reviewStatus !== "pending") ? (
              <p className="mt-3 text-sm leading-6 text-muted-foreground">
                {reviewBanner}
              </p>
            ) : null}
          </div>
        </div>

        {issueProposal ? (
          <section className="border-t border-[color:var(--border-soft)] px-5 py-4">
            <div className="mb-3 flex items-center justify-between gap-3">
              <div className="text-sm font-semibold text-foreground">Proposal details</div>
              {presentation === "inline" && (sidePanel || proposalDetailsCanExpand) ? (
                <button
                  type="button"
                  {...(!sidePanel ? {
                    "aria-controls": proposalDetailsId,
                    "aria-expanded": proposalDetailsExpanded,
                  } : {})}
                  className="inline-flex items-center gap-1 rounded-[var(--radius-sm)] px-1.5 py-1 text-xs font-medium text-[color:var(--accent-strong)] transition-colors hover:bg-[color:color-mix(in_oklab,var(--surface-proposal)_55%,transparent)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--ring)]"
                  onClick={sidePanel
                    ? openIssueProposalPanel
                    : () => setProposalDetailsExpanded((current) => !current)}
                >
                  {sidePanel || !proposalDetailsExpanded ? "Show full proposal" : "Show less"}
                  <ChevronDown
                    className={cn(
                      "h-3.5 w-3.5 transition-transform duration-200",
                      !sidePanel && proposalDetailsExpanded && "rotate-180",
                    )}
                    aria-hidden="true"
                  />
                </button>
              ) : null}
            </div>
            <div
              id={proposalDetailsId}
              ref={proposalDetailsRef}
              className={cn(
                "chat-review-details-body text-sm leading-6 text-muted-foreground",
                presentation === "inline"
                  && (sidePanel || !proposalDetailsExpanded)
                  && "chat-review-details-body--collapsed",
                presentation === "inline"
                  && proposalDetailsCanExpand
                  && (sidePanel || !proposalDetailsExpanded)
                  && "chat-review-details-body--can-expand",
              )}
            >
              <MarkdownBody skillReferences={skillReferences} onLinkClick={onMarkdownLinkClick} enableCodeBlockCopy enableImagePreview={false}>
                {proposalDescription}
              </MarkdownBody>
            </div>
          </section>
        ) : null}

        {operationProposal?.patch && typeof operationProposal.patch === "object" ? (
          <div className="border-t border-[color:var(--border-soft)] px-5 py-4">
            <pre className="overflow-x-auto rounded-[var(--radius-lg)] border border-[color:var(--border-soft)] bg-[color:color-mix(in_oklab,var(--surface-shell)_88%,transparent)] p-3 text-xs text-muted-foreground">
              {JSON.stringify(operationProposal.patch, null, 2)}
            </pre>
          </div>
        ) : null}

        {showReviewOutcome ? (
          <section
            data-testid="proposal-review-outcome"
            className="chat-review-outcome border-t border-[color:var(--border-soft)] px-5 py-4"
          >
            {issueCreatedParts ? (
              <div data-testid="proposal-review-receipt" className="flex min-w-0 items-center gap-3">
                <span className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-[var(--radius-sm)] bg-[color:color-mix(in_oklab,rgb(22_163_74)_13%,var(--surface-elevated))] text-green-700 dark:text-green-300" aria-hidden="true">
                  <CheckCircle2 className="h-3.5 w-3.5" />
                </span>
                <div className="min-w-0 text-sm leading-6 text-foreground">
                  <span className="font-medium">Approved</span>
                  <span className="px-1.5 text-muted-foreground">·</span>
                  <span className="text-muted-foreground">Issue </span>
                  <Link
                    to={`/issues/${issueCreatedParts.issueRef}`}
                    className="chat-system-issue-link"
                    aria-label={`Open issue ${issueCreatedParts.issueRef}`}
                  >
                    {issueCreatedParts.issueRef}
                  </Link>
                  <span className="text-muted-foreground"> created</span>
                </div>
              </div>
            ) : null}

            {!showDecisionNote && resolvedDecisionNote ? (
              <div
                className={cn(
                  "chat-review-note mt-3 rounded-[var(--radius-md)] px-3.5 py-3",
                  reviewStatus === "revision_requested" && "chat-review-note--revision",
                  reviewStatus === "approved" && "chat-review-note--approved",
                )}
              >
                <div className="flex min-w-0 items-start gap-3">
                  {reviewStatus === "revision_requested" ? (
                    <span className="chat-review-note-icon mt-0.5 inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-[var(--radius-sm)]" aria-hidden="true">
                      <AlertTriangle className="h-3.5 w-3.5" />
                    </span>
                  ) : null}
                  <div className="min-w-0 flex-1">
                    <div className="chat-review-note-header text-[11px] font-medium">
                      {resolvedDecisionNoteLabel}
                    </div>
                    <p className="chat-review-note-body mt-1.5 whitespace-pre-wrap break-words text-sm leading-6 text-foreground/90">
                      {resolvedDecisionNote}
                    </p>
                  </div>
                </div>
              </div>
            ) : null}
          </section>
        ) : null}

        {showReviewControls ? (
          <div
            className={cn(
              "border-t border-[color:var(--border-soft)] px-5 py-5",
              presentation === "side-panel" && "chat-proposal-panel-actions sticky bottom-0 z-10 mt-auto !px-4 !py-4",
            )}
          >
            {showDecisionNote ? (
              <label className="block space-y-2">
                <span className="text-xs font-medium text-muted-foreground">
                  {showRevisionAction || showOperationActions ? "Reply and execution feedback" : "Decision note"}
                </span>
                <div
                  id={decisionNoteId}
                  data-testid="proposal-review-note"
                  className="chat-field rounded-[var(--radius-lg)] px-3 py-2.5"
                >
                  <MarkdownEditor
                    value={decisionNote}
                    onChange={onDecisionNoteChange}
                    mentions={decisionNoteMentions}
                    onMentionQueryChange={onDecisionNoteMentionQueryChange}
                    onInlineTokenClick={onDecisionNoteInlineTokenClick}
                    mentionMenuSize="compact"
                    plainText
                    bordered={false}
                    placeholder={
                      showRevisionAction || showOperationActions
                        ? "Optional for approval or rejection. Required for Request changes."
                        : "Optional note for approval or rejection."
                    }
                    className="rounded-[var(--radius-md)] bg-transparent"
                    contentClassName={cn(
                      "min-h-[88px] bg-transparent text-sm leading-6 text-foreground",
                      presentation === "side-panel" && "!min-h-16",
                    )}
                  />
                </div>
              </label>
            ) : null}

            <div className={cn("mt-4 flex flex-wrap gap-2", presentation === "side-panel" && "!mt-3")}>
              {showApprovalActions && message.approval ? (
                <>
                  <Button
                    size="sm"
                    className={cn(
                      "bg-green-700 text-white hover:bg-green-600 dark:bg-green-600 dark:hover:bg-green-500",
                      presentation === "side-panel" && "px-3 text-xs",
                    )}
                    data-testid="proposal-review-approve"
                    disabled={actionPending}
                    onClick={() => onApprovalAction(message.approval!.id, "approve", message.id)}
                  >
                    {presentation === "side-panel" && issueProposal ? "Approve & create issue" : "Approve"}
                  </Button>
                  {showRevisionAction ? (
                    <Button
                      size="sm"
                      variant="outline"
                      className={cn("text-foreground", presentation === "side-panel" && "px-3 text-xs")}
                      data-testid="proposal-review-request-revision"
                      disabled={actionPending}
                      onClick={() => onApprovalAction(message.approval!.id, "requestRevision", message.id)}
                    >
                      Request changes
                    </Button>
                  ) : null}
                  <Button
                    size="sm"
                    variant="outline"
                    className={cn(
                      "border-destructive/30 text-destructive hover:bg-destructive/10",
                      presentation === "side-panel" && "px-3 text-xs",
                    )}
                    data-testid="proposal-review-reject"
                    disabled={actionPending}
                    onClick={() => onApprovalAction(message.approval!.id, "reject", message.id)}
                  >
                    Reject
                  </Button>
                </>
              ) : null}
              {showOperationActions ? (
                <>
                  <Button
                    size="sm"
                    className="bg-green-700 text-white hover:bg-green-600 dark:bg-green-600 dark:hover:bg-green-500"
                    disabled={actionPending}
                    onClick={() => onResolveOperationProposal(message.id, "approve", decisionNote)}
                  >
                    Approve
                  </Button>
                  <Button
                    size="sm"
                    variant="outline"
                    className="text-foreground"
                    disabled={actionPending}
                    onClick={() => onResolveOperationProposal(message.id, "requestRevision", decisionNote)}
                  >
                    Request changes
                  </Button>
                  <Button
                    size="sm"
                    variant="outline"
                    className="border-destructive/30 text-destructive hover:bg-destructive/10"
                    disabled={actionPending}
                    onClick={() => onResolveOperationProposal(message.id, "reject", decisionNote)}
                  >
                    Reject
                  </Button>
                </>
              ) : null}
              {canConvertDirectly ? (
                <Button
                  size="sm"
                  variant="outline"
                  className="text-foreground"
                  disabled={actionPending}
                  onClick={() => onConvertToIssue(message)}
                >
                  Create issue
                </Button>
              ) : null}
            </div>
          </div>
        ) : null}
      </div>
      )}
    </div>
  );
}

export const chatMessageHoverBarClass =
  "opacity-0 transition-opacity duration-150 group-hover:opacity-100 group-focus-within:opacity-100";

export type ChatTurnBranchControls = {
  current: number;
  total: number;
  canPrev: boolean;
  canNext: boolean;
  onPrev: () => void;
  onNext: () => void;
};

function ChatTurnBranchSelector({ controls }: { controls: ChatTurnBranchControls }) {
  return (
    <span className="inline-flex items-center gap-0.5 rounded-md px-0.5 text-[11px] tabular-nums text-muted-foreground">
      <button
        type="button"
        className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-md hover:bg-[color:var(--surface-active)] hover:text-foreground disabled:pointer-events-none disabled:opacity-30"
        aria-label="Previous branch"
        disabled={!controls.canPrev}
        onClick={controls.onPrev}
      >
        <ChevronLeft className="h-4 w-4" />
      </button>
      <span className="min-w-[2.25rem] text-center">
        {controls.current}/{controls.total}
      </span>
      <button
        type="button"
        className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-md hover:bg-[color:var(--surface-active)] hover:text-foreground disabled:pointer-events-none disabled:opacity-30"
        aria-label="Next branch"
        disabled={!controls.canNext}
        onClick={controls.onNext}
      >
        <ChevronRight className="h-4 w-4" />
      </button>
    </span>
  );
}

function CopyMessageButton({ onClick }: { onClick: () => void }) {
  return (
    <TooltipProvider>
      <Tooltip>
        <TooltipTrigger asChild>
          <button
            type="button"
            className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-md hover:bg-[color:var(--surface-active)] hover:text-foreground"
            aria-label="Copy message"
            onClick={onClick}
          >
            <Copy className="h-4 w-4" />
          </button>
        </TooltipTrigger>
        <TooltipContent side="top" sideOffset={8}>
          Copy message
        </TooltipContent>
      </Tooltip>
    </TooltipProvider>
  );
}

export function ChatLongMessageBody({
  body,
  message,
  skillReferences,
  onMarkdownLinkClick,
  className,
}: {
  body: string;
  message?: ChatMessage;
  skillReferences: MarkdownSkillReferencePreview[];
  onMarkdownLinkClick?: MarkdownLinkClickHandler;
  className?: string;
}) {
  const renderedMessage = message && message.body !== body
    ? { ...message, body }
    : message;
  return (
    <div className={cn("min-w-0", className)}>
      <div data-testid="chat-long-message-body" className="min-w-0">
        {renderedMessage ? (
          <ChatInlineVisualContent
            message={renderedMessage}
            markdownProps={{
              skillReferences,
              onLinkClick: onMarkdownLinkClick,
              enableCodeBlockCopy: true,
            }}
          />
        ) : (
          <MarkdownBody
            skillReferences={skillReferences}
            onLinkClick={onMarkdownLinkClick}
            enableCodeBlockCopy
          >
            {body}
          </MarkdownBody>
        )}
      </div>
    </div>
  );
}

type ChatUserPlainTextPart =
  | { kind: "text"; text: string }
  | { kind: "link"; href: string; label: string }
  | { kind: "mention"; href: string; label: string; mention: ParsedMentionChip }
  | { kind: "skill"; href: string; label: string };

function currentOrganizationPrefixFromLocation(): string | null {
  if (typeof window === "undefined") return null;
  return extractOrganizationPrefixFromPath(window.location.pathname);
}

function findClosingMarkdownToken(source: string, token: string, fromIndex: number) {
  const index = source.indexOf(token, fromIndex);
  return index >= 0 ? index : null;
}

function findClosingMarkdownParen(source: string, fromIndex: number) {
  let escaped = false;
  for (let index = fromIndex; index < source.length; index += 1) {
    const char = source[index];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (char === "\\") {
      escaped = true;
      continue;
    }
    if (char === ")") return index;
  }
  return null;
}

function unescapeMarkdownLinkLabel(value: string) {
  return value.replace(/\\([\\[\]])/gu, "$1");
}

function normalizeBareLinkHref(value: string) {
  return value.startsWith("www.") ? `https://${value}` : value;
}

function splitTrailingBareLinkPunctuation(value: string) {
  const match = value.match(/^(.+?)([),.!?:;]+)?$/u);
  return {
    linkText: match?.[1] ?? value,
    trailing: match?.[2] ?? "",
  };
}

function pushLiteralTextParts(parts: ChatUserPlainTextPart[], text: string) {
  const linkRe = /(?:https?:\/\/|www\.)[^\s<>"']+/giu;
  let cursor = 0;
  for (const match of text.matchAll(linkRe)) {
    const index = match.index ?? 0;
    const rawMatch = match[0];
    if (index > cursor) {
      parts.push({ kind: "text", text: text.slice(cursor, index) });
    }
    const { linkText, trailing } = splitTrailingBareLinkPunctuation(rawMatch);
    if (linkText) {
      parts.push({ kind: "link", href: normalizeBareLinkHref(linkText), label: linkText });
    }
    if (trailing) {
      parts.push({ kind: "text", text: trailing });
    }
    cursor = index + rawMatch.length;
  }
  if (cursor < text.length) {
    parts.push({ kind: "text", text: text.slice(cursor) });
  }
}

function isRenderablePlainLinkHref(value: string) {
  const trimmed = value.trim();
  if (!trimmed) return false;
  if (trimmed.startsWith("/") || trimmed.startsWith("#")) return true;
  if (/^(?:https?:\/\/|mailto:|file:\/\/)/iu.test(trimmed)) return true;
  return !/^[a-z][a-z\d+.-]*:/iu.test(trimmed) && !/[\s<>]/u.test(trimmed);
}

function renderedPlainLinkHref(href: string, organizationPrefix: string | null | undefined) {
  if (href.startsWith("/") && !href.startsWith("//")) {
    return applyOrganizationPrefix(href, organizationPrefix);
  }
  return href;
}

function splitChatUserPlainTextParts(source: string): ChatUserPlainTextPart[] {
  const parts: ChatUserPlainTextPart[] = [];
  let cursor = 0;
  let textStart = 0;

  function pushText(end: number) {
    if (end > textStart) {
      pushLiteralTextParts(parts, source.slice(textStart, end));
    }
  }

  while (cursor < source.length) {
    if (source[cursor] !== "[" || source[cursor - 1] === "!") {
      cursor += 1;
      continue;
    }

    const closeBracket = findClosingMarkdownToken(source, "]", cursor + 1);
    if (closeBracket === null || source[closeBracket + 1] !== "(") {
      cursor += 1;
      continue;
    }

    const closeParen = findClosingMarkdownParen(source, closeBracket + 2);
    if (closeParen === null) {
      cursor += 1;
      continue;
    }

    const rawLabel = source.slice(cursor + 1, closeBracket);
    const href = source.slice(closeBracket + 2, closeParen).trim();
    const label = unescapeMarkdownLinkLabel(rawLabel);
    const mention = parseMentionChipHref(href);
    if (mention) {
      pushText(cursor);
      parts.push({ kind: "mention", href, label: stripMentionChipLabelPrefix(label), mention });
      cursor = closeParen + 1;
      textStart = cursor;
      continue;
    }

    const skillReference = parseSkillReference(href, label);
    if (skillReference) {
      pushText(cursor);
      parts.push({ kind: "skill", href: skillReference.href, label: skillReference.label });
      cursor = closeParen + 1;
      textStart = cursor;
      continue;
    }

    if (isRenderablePlainLinkHref(href)) {
      pushText(cursor);
      parts.push({ kind: "link", href, label });
      cursor = closeParen + 1;
      textStart = cursor;
      continue;
    }

    cursor += 1;
  }

  pushText(source.length);
  return parts.length > 0 ? parts : [{ kind: "text", text: source }];
}

function normalizeSkillReferenceLookupKey(value: string | null | undefined) {
  return value?.trim().replace(/\/+$/u, "").toLowerCase() ?? "";
}

function resolvedMentionFromCurrentOptions(mention: ParsedMentionChip, mentions: MentionOption[]): ParsedMentionChip {
  if (mention.kind === "agent") {
    const current = mentions.find((option) => option.kind === "agent" && option.agentId === mention.agentId);
    return { ...mention, icon: current?.agentIcon ?? mention.icon };
  }
  if (mention.kind === "project") {
    const current = mentions.find((option) => option.kind === "project" && option.projectId === mention.projectId);
    return { ...mention, color: current?.projectColor ?? mention.color, icon: current?.projectIcon ?? mention.icon };
  }
  if (mention.kind === "issue") {
    const current = mentions.find((option) => option.kind === "issue" && option.issueId === mention.issueId);
    return { ...mention, status: current?.issueStatus ?? mention.status };
  }
  return mention;
}

function resolvedMentionLabel(mention: ParsedMentionChip, fallbackLabel: string, mentions: MentionOption[]) {
  if (mention.kind === "agent") {
    return mentions.find((option) => option.kind === "agent" && option.agentId === mention.agentId)?.name ?? fallbackLabel;
  }
  if (mention.kind === "project") {
    return mentions.find((option) => option.kind === "project" && option.projectId === mention.projectId)?.name ?? fallbackLabel;
  }
  if (mention.kind === "issue") {
    const current = mentions.find((option) => option.kind === "issue" && option.issueId === mention.issueId)?.name;
    return current ?? fallbackLabel;
  }
  if (mention.kind === "automation") {
    return mentions.find((option) => option.kind === "automation" && option.automationId === mention.automationId)?.name
      ?? mention.title?.trim()
      ?? fallbackLabel;
  }
  if (mention.kind === "chat") {
    return mentions.find((option) => option.kind === "chat" && option.chatConversationId === mention.conversationId)?.name ?? fallbackLabel;
  }
  if (mention.kind === "library_doc") {
    return mentions.find((option) => option.kind === "library_doc" && option.libraryDocumentId === mention.documentId)?.name ?? fallbackLabel;
  }
  if (mention.kind === "library_entry") {
    return mentions.find((option) => option.kind === "library_file" && option.libraryEntryId === mention.entryId)?.name ?? fallbackLabel;
  }
  if (mention.kind === "library_file") {
    return mentions.find((option) => option.kind === "library_file" && option.libraryFilePath === mention.filePath)?.name ?? fallbackLabel;
  }
  if (mention.kind === "library_directory") {
    return mentions.find((option) => option.kind === "library_directory" && option.libraryDirectoryPath === mention.directoryPath)?.name ?? fallbackLabel;
  }
  return fallbackLabel;
}

function ChatUserIssueMentionLink({
  mention,
  label,
  targetHref,
  onClick,
}: {
  mention: Extract<ParsedMentionChip, { kind: "issue" }>;
  label: string;
  targetHref: string;
  onClick: (event: ReactMouseEvent<HTMLAnchorElement>) => void;
}) {
  const resolvedMention = useResolvedIssueMention(mention);
  const mentionLink = (
    <Link
      to={targetHref}
      className={cn(
        "rudder-mention-chip rudder-mention-chip--issue",
        resolvedMention.status && "rudder-mention-chip--with-status-icon",
      )}
      data-mention-kind="issue"
      data-mention-comment={resolvedMention.commentId ? "true" : undefined}
      data-mention-status={resolvedMention.status ?? undefined}
      title={label}
      style={mentionChipInlineStyle(resolvedMention)}
      onClick={onClick}
    >
      <span className="rudder-inline-token-label">{label}</span>
    </Link>
  );

  return (
    <RudderEntityPreview mention={resolvedMention} label={label}>
      {mentionLink}
    </RudderEntityPreview>
  );
}

export function ChatUserPlainTextBody({
  body,
  skillReferences,
  onMarkdownLinkClick,
  className,
}: {
  body: string;
  skillReferences: MarkdownSkillReferencePreview[];
  onMarkdownLinkClick?: MarkdownLinkClickHandler;
  className?: string;
}) {
  const { mentions } = useMarkdownMentions();
  const organizationPrefix = currentOrganizationPrefixFromLocation();
  const parts = useMemo(() => splitChatUserPlainTextParts(body), [body]);
  const skillPreviewByHref = useMemo(
    () => new Map(
      (skillReferences ?? [])
        .map((preview) => [normalizeSkillReferenceLookupKey(preview.href), preview] as const)
        .filter(([key]) => key.length > 0),
    ),
    [skillReferences],
  );
  const skillPreviewByLabel = useMemo(
    () => new Map(
      (skillReferences ?? [])
        .map((preview) => [normalizeSkillReferenceLookupKey(preview.label), preview] as const)
        .filter(([key]) => key.length > 0),
    ),
    [skillReferences],
  );
  const handlePlainTextLinkClick = (event: ReactMouseEvent<HTMLAnchorElement>, href: string, label: string) => {
    const handled = onMarkdownLinkClick?.({ event, href, label });
    if (handled) {
      event.preventDefault();
    }
  };

  return (
    <div className={cn("min-w-0 whitespace-pre-wrap break-words", className)}>
      {parts.map((part, index) => {
        if (part.kind === "text") {
          return <span key={index}>{part.text}</span>;
        }
        if (part.kind === "link") {
          const href = renderedPlainLinkHref(part.href, organizationPrefix);
          const isExternal = /^(?:https?:\/\/|mailto:|\/\/)/iu.test(href);
          const websiteUrl = websiteUrlFromMarkdownHref(href);
          if (websiteUrl) {
            return (
              <a
                key={`${part.href}-${index}`}
                href={href}
                target="_blank"
                rel="noreferrer noopener"
                title={part.label}
                className="rudder-website-link"
                onClick={(event) => handlePlainTextLinkClick(event, href, part.label)}
              >
                <WebsiteLinkIcon url={websiteUrl} />
                <span className="rudder-website-link-label rudder-inline-token-label">{part.label}</span>
              </a>
            );
          }
          return (
            <a
              key={`${part.href}-${index}`}
              href={href}
              target={isExternal ? "_blank" : undefined}
              rel={isExternal ? "noreferrer noopener" : "noreferrer"}
              onClick={(event) => handlePlainTextLinkClick(event, href, part.label)}
            >
              {part.label}
            </a>
          );
        }
        if (part.kind === "skill") {
          const preview =
            skillPreviewByHref.get(normalizeSkillReferenceLookupKey(part.href))
            ?? skillPreviewByLabel.get(normalizeSkillReferenceLookupKey(part.label))
            ?? null;
          const skillLabel = formatSkillReferenceDisplayLabel(preview?.label) || part.label;
          return (
            <SkillReferenceToken
              key={`${part.href}-${index}`}
              label={skillLabel}
              preview={preview}
              fallbackOpenHref={resolveSkillReferenceOpenHref(part.href)}
              onOpen={onMarkdownLinkClick
                ? (event, targetHref, targetLabel) => {
                    handlePlainTextLinkClick(event, targetHref, targetLabel);
                  }
                : undefined}
            />
          );
        }

        const mention = resolvedMentionFromCurrentOptions(part.mention, mentions);
        const mentionLabel = resolvedMentionLabel(mention, part.label, mentions);
        const targetHref = applyOrganizationPrefix(mentionChipNavigationPath(mention), organizationPrefix);
        if (mention.kind === "issue") {
          return (
            <ChatUserIssueMentionLink
              key={`${part.href}-${index}`}
              mention={mention}
              label={mentionLabel}
              targetHref={targetHref}
              onClick={(event) => handlePlainTextLinkClick(event, targetHref, mentionLabel)}
            />
          );
        }
        const mentionLink = (
          <Link
            key={`${part.href}-${index}`}
            to={targetHref}
            className={cn(
              "rudder-mention-chip",
              `rudder-mention-chip--${mention.kind}`,
              mention.kind === "project" && "rudder-project-mention-chip",
            )}
            data-mention-kind={mention.kind}
            title={mentionLabel}
            style={mentionChipInlineStyle(mention)}
            onClick={(event) => handlePlainTextLinkClick(event, targetHref, mentionLabel)}
          >
            <span className="rudder-inline-token-label">{mentionLabel}</span>
          </Link>
        );
        if (mention.kind === "automation" || mention.kind === "chat" || mention.kind === "plugin") return mentionLink;
        return (
          <RudderEntityPreview key={`${part.href}-${index}`} mention={mention} label={mentionLabel}>
            {mentionLink}
          </RudderEntityPreview>
        );
      })}
    </div>
  );
}

export function issueCreatedSystemMessageParts(message: ChatMessage) {
  const payload = message.structuredPayload;
  if (!payload || payload.eventType !== "issue_created") return null;

  const issueId = readStructuredPayloadString(payload, "issueId");
  const issueIdentifier = readStructuredPayloadString(payload, "issueIdentifier");
  const issueRef = issueIdentifier ?? issueId;
  if (!issueRef) return null;

  const issueRefIndex = message.body.indexOf(issueRef);
  if (issueRefIndex < 0) return null;

  return {
    issueRef,
    prefix: message.body.slice(0, issueRefIndex),
    suffix: message.body.slice(issueRefIndex + issueRef.length),
  };
}

export function shouldAttachIssueCreatedSystemMessage(
  previous: ChatMessage | null | undefined,
  current: ChatMessage | null | undefined,
) {
  if (!previous || !current) return false;
  if (previous.kind !== "issue_proposal" || previous.approval?.status !== "approved") return false;
  return Boolean(issueCreatedSystemMessageParts(current));
}

export function shouldAttachApprovalFeedbackSystemMessage(
  proposalMessage: ChatMessage | null | undefined,
  issueCreatedMessage: ChatMessage | null | undefined,
  current: ChatMessage | null | undefined,
) {
  if (!proposalMessage || !issueCreatedMessage || !current) return false;
  if (!shouldAttachIssueCreatedSystemMessage(proposalMessage, issueCreatedMessage)) return false;
  const payload = current.structuredPayload;
  if (!payload || payload.eventType !== "approval_feedback") return false;
  const proposalApprovalId = proposalMessage.approval?.id ?? proposalMessage.approvalId ?? null;
  const feedbackApprovalId = readStructuredPayloadString(payload, "approvalId");
  if (proposalApprovalId && feedbackApprovalId && proposalApprovalId !== feedbackApprovalId) return false;
  return Boolean(proposalMessage.approval?.decisionNote ?? readStructuredPayloadString(payload, "decisionNote") ?? current.body.trim());
}

function automationSourceSystemMessageParts(message: ChatMessage) {
  const payload = message.structuredPayload;
  if (!payload || (payload.eventType !== "automation_source" && payload.eventType !== "automation_created")) return null;

  const automationId = readStructuredPayloadString(payload, "automationId");
  const automationTitle = readStructuredPayloadString(payload, "automationTitle") ?? "automation";
  if (!automationId) return null;

  return {
    automationId,
    automationTitle,
  };
}

function isAutomationSystemMessage(message: ChatMessage) {
  const eventType = message.structuredPayload?.eventType;
  return eventType === "automation_source" || eventType === "automation_created";
}

export function ChatSystemMessageBody({
  message,
  skillReferences,
  onMarkdownLinkClick,
}: {
  message: ChatMessage;
  skillReferences: MarkdownSkillReferencePreview[];
  onMarkdownLinkClick?: MarkdownLinkClickHandler;
}) {
  const issueCreatedParts = issueCreatedSystemMessageParts(message);
  const automationSourceParts = automationSourceSystemMessageParts(message);
  const chatForkParts = chatForkSystemMessageParts(message);
  const sideChatStartedParts = sideChatStartedSystemMessageParts(message);

  if (sideChatStartedParts) {
    return (
      <span className="min-w-0 flex-1 leading-5">
        Side Chat started from{" "}
        <Link
          to={`/messenger/chat/${sideChatStartedParts.sourceConversationId}`}
          className="chat-system-issue-link"
          aria-label={`Open source chat ${sideChatStartedParts.sourceConversationTitle}`}
        >
          {sideChatStartedParts.sourceConversationTitle}
        </Link>
        .
      </span>
    );
  }

  if (chatForkParts) {
    const sourceChatHref = `chat://${chatForkParts.sourceConversationId}`;
    const sourceMessageHref = chatForkParts.sourceMessageId
      ? `${sourceChatHref}?messageId=${encodeURIComponent(chatForkParts.sourceMessageId)}`
      : null;
    const handleSourceMessageClick = (event: ReactMouseEvent<HTMLAnchorElement>) => {
      if (!sourceMessageHref) return;
      onMarkdownLinkClick?.({ event, href: sourceMessageHref, label: "message" });
    };

    return (
      <span className="min-w-0 flex-1 leading-5">
        Forked from{" "}
        <Link
          to={`/messenger/chat/${chatForkParts.sourceConversationId}`}
          className="chat-system-issue-link"
          aria-label={`Open source chat ${chatForkParts.sourceConversationTitle}`}
        >
          {chatForkParts.sourceConversationTitle}
        </Link>
        {sourceMessageHref ? (
          <>
            {" "}at{" "}
            <a
              href={sourceMessageHref}
              className="chat-system-issue-link chat-system-message-link"
              aria-label="Open source message"
              onClick={handleSourceMessageClick}
            >
              message
            </a>
          </>
        ) : null}
        .
      </span>
    );
  }

  if (automationSourceParts) {
    if (message.structuredPayload?.eventType === "automation_created") {
      return (
        <span className="min-w-0 flex-1 leading-5">
          Created automation{" "}
          <Link
            to={`/automations/${automationSourceParts.automationId}`}
            className="chat-system-issue-link"
            aria-label={`Open automation ${automationSourceParts.automationTitle}`}
          >
            {automationSourceParts.automationTitle}
          </Link>
          {" "}from this chat conversation.
        </span>
      );
    }
    return (
      <span className="min-w-0 flex-1 leading-5">
        From automation{" "}
        <Link
          to={`/automations/${automationSourceParts.automationId}`}
          className="chat-system-issue-link"
          aria-label={`Open automation ${automationSourceParts.automationTitle}`}
        >
          {automationSourceParts.automationTitle}
        </Link>
        .
      </span>
    );
  }

  if (issueCreatedParts) {
    return (
      <span className="min-w-0 flex-1 leading-5">
        {issueCreatedParts.prefix}
        <Link
          to={`/issues/${issueCreatedParts.issueRef}`}
          className="chat-system-issue-link"
          aria-label={`Open issue ${issueCreatedParts.issueRef}`}
        >
          {issueCreatedParts.issueRef}
        </Link>
        {issueCreatedParts.suffix}
      </span>
    );
  }

  return (
    <MarkdownBody skillReferences={skillReferences} onLinkClick={onMarkdownLinkClick} enableCodeBlockCopy>
      {message.body}
    </MarkdownBody>
  );
}

export function AskUserHistoryRecord({
  message,
  request,
  answered,
  conversation,
  agents,
  skillReferences,
  onMarkdownLinkClick,
}: {
  message: ChatMessage;
  request: ChatAskUserRequest;
  answered: boolean;
  conversation: ChatConversation;
  agents: Agent[] | undefined;
  skillReferences: MarkdownSkillReferencePreview[];
  onMarkdownLinkClick?: MarkdownLinkClickHandler;
}) {
  return (
    <div data-testid="chat-ask-user-history" className="flex justify-start transition-all duration-200">
      <div className="group w-full max-w-3xl px-1 py-1">
        <ChatAssistantAttributionRow
          replyingAgentId={message.replyingAgentId ?? null}
          conversation={conversation}
          agents={agents}
        />
        {message.body.trim().length > 0 ? (
          <ChatLongMessageBody
            body={message.body}
            skillReferences={skillReferences}
            onMarkdownLinkClick={onMarkdownLinkClick}
            className="max-w-[72ch] text-[15px] leading-7 text-foreground"
          />
        ) : null}
        <div className="mt-3 max-w-[72ch] rounded-lg border border-border bg-card px-3 py-2.5 text-sm shadow-[var(--shadow-sm)]">
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-medium text-foreground">
              {answered ? "Input requested" : "Input needed"}
            </span>
            <span className="rounded-full bg-muted px-2 py-0.5 text-[11px] text-muted-foreground">
              {answered ? "Answered" : "Waiting"}
            </span>
          </div>
          <div className="mt-1.5 space-y-1 text-muted-foreground">
            {request.questions.map((question) => (
              <div key={question.id} className="truncate">
                {askUserQuestionTitle(question)}
              </div>
            ))}
          </div>
        </div>
      </div>
    </div>
  );
}

export function AskUserAnswerBubble({
  answer,
  animate = false,
}: {
  answer: AskUserAnswerRecord;
  animate?: boolean;
}) {
  return (
    <div
      data-testid="chat-ask-user-answer"
      data-message-highlight-target="true"
      data-motion={animate ? "submitted" : undefined}
      className={cn(
        "chat-message-user w-fit max-w-[min(100%,72ch)] rounded-[var(--radius-xl)] px-4 py-3 shadow-[var(--shadow-sm)]",
        animate && "motion-chat-ask-user-answer-pop",
      )}
      aria-label="Answered requested input"
    >
      <div className="flex items-center gap-2 text-sm font-semibold text-foreground">
        <CheckCircle2 className="h-4 w-4 text-[color:var(--accent-strong)]" aria-hidden />
        <span>Answered</span>
      </div>
      <div className="mt-2 space-y-2">
        {answer.map((entry) => (
          <div key={entry.questionId} className="min-w-0">
            <div className="text-xs font-medium text-muted-foreground">{entry.title}</div>
            <div className="mt-0.5 whitespace-pre-wrap text-[15px] leading-6 text-foreground">
              {entry.answer}
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}

type AskUserPanelDraftState = ChatAskUserDraft & {
  scopeKey: string;
};

function emptyAskUserPanelDraft(scopeKey: string): AskUserPanelDraftState {
  return {
    scopeKey,
    selectedByQuestionId: {},
    freeformByQuestionId: {},
    currentQuestionIndex: 0,
    reviewingAnswers: false,
  };
}

function normalizeAskUserPanelDraft(
  draft: ChatAskUserDraft | null,
  request: ChatAskUserRequest,
  scopeKey: string,
): AskUserPanelDraftState {
  if (!draft) return emptyAskUserPanelDraft(scopeKey);

  const questionIds = new Set(request.questions.map((question) => question.id));
  const optionIdsByQuestionId = new Map(
    request.questions.map((question) => [
      question.id,
      new Set([...question.options.map((option) => option.id), "__other"]),
    ]),
  );
  const selectedByQuestionId: Record<string, string[]> = {};
  for (const [questionId, selected] of Object.entries(draft.selectedByQuestionId)) {
    if (!questionIds.has(questionId)) continue;
    const optionIds = optionIdsByQuestionId.get(questionId);
    const normalized = selected.filter((optionId) => optionIds?.has(optionId));
    if (normalized.length > 0) selectedByQuestionId[questionId] = normalized;
  }

  const freeformByQuestionId: Record<string, string> = {};
  for (const [questionId, text] of Object.entries(draft.freeformByQuestionId)) {
    if (questionIds.has(questionId) && text.length > 0) freeformByQuestionId[questionId] = text;
  }

  const maxQuestionIndex = Math.max(request.questions.length - 1, 0);
  return {
    scopeKey,
    selectedByQuestionId,
    freeformByQuestionId,
    currentQuestionIndex: Math.min(Math.max(draft.currentQuestionIndex, 0), maxQuestionIndex),
    reviewingAnswers: request.questions.length > 1 && draft.reviewingAnswers,
  };
}

function askUserRequestDraftShapeKey(request: ChatAskUserRequest) {
  return request.questions.map((question) => [
    question.id,
    question.selectionMode ?? "single",
    question.options.map((option) => option.id).join(","),
  ].join(":")).join("|");
}

export function AskUserPanel({
  message,
  request,
  disabled,
  submitDisabled = false,
  checking = false,
  pendingFiles,
  onAddAttachment,
  onDropAttachments,
  onRemovePendingFile,
  onPasteAttachment,
  onSubmit,
}: {
  message: ChatMessage;
  request: ChatAskUserRequest;
  disabled: boolean;
  submitDisabled?: boolean;
  checking?: boolean;
  pendingFiles: File[];
  onAddAttachment: () => void;
  onDropAttachments: (files: Iterable<File>) => void | Promise<void>;
  onRemovePendingFile: (fileKey: string) => void;
  onPasteAttachment: (event: ReactClipboardEvent<HTMLDivElement>) => void;
  onSubmit: (body: string) => void;
}) {
  const draftScopeKey = `${message.orgId}:${message.id}`;
  const requestDraftShapeKey = askUserRequestDraftShapeKey(request);
  const [draftState, setDraftState] = useState(() =>
    normalizeAskUserPanelDraft(readChatAskUserDraft(message.orgId, message.id), request, draftScopeKey)
  );
  const activeDraftState = draftState.scopeKey === draftScopeKey
    ? draftState
    : emptyAskUserPanelDraft(draftScopeKey);
  const selectedByQuestionId = activeDraftState.selectedByQuestionId;
  const freeformByQuestionId = activeDraftState.freeformByQuestionId;
  const currentQuestionIndex = activeDraftState.currentQuestionIndex;
  const reviewingAnswers = activeDraftState.reviewingAnswers;
  const {
    active: fileDragActive,
    targetProps: fileDropTargetProps,
  } = useChatComposerFileDrop(onDropAttachments);

  useEffect(() => {
    setDraftState(normalizeAskUserPanelDraft(
      readChatAskUserDraft(message.orgId, message.id),
      request,
      draftScopeKey,
    ));
  }, [draftScopeKey, message.id, message.orgId, requestDraftShapeKey]);

  useEffect(() => {
    if (draftState.scopeKey !== draftScopeKey) return;
    saveChatAskUserDraft(message.orgId, message.id, {
      selectedByQuestionId: draftState.selectedByQuestionId,
      freeformByQuestionId: draftState.freeformByQuestionId,
      currentQuestionIndex: draftState.currentQuestionIndex,
      reviewingAnswers: draftState.reviewingAnswers,
    });
  }, [
    draftScopeKey,
    draftState.currentQuestionIndex,
    draftState.freeformByQuestionId,
    draftState.reviewingAnswers,
    draftState.scopeKey,
    draftState.selectedByQuestionId,
    message.id,
    message.orgId,
  ]);

  const answers = useMemo(() => {
    const next: Record<string, AskUserAnswerValue> = {};
    for (const question of request.questions) {
      const selected = selectedByQuestionId[question.id] ?? [];
      const isMultiple = question.selectionMode === "multiple";
      if (!isMultiple && selected[0] === "__other") {
        const text = freeformByQuestionId[question.id]?.trim() ?? "";
        if (text) next[question.id] = { kind: "freeform", text };
        continue;
      }
      const labels = selected
        .filter((optionId) => optionId !== "__other")
        .map((optionId) => question.options.find((entry) => entry.id === optionId)?.label)
        .filter((label): label is string => Boolean(label));
      if (selected.includes("__other")) {
        const text = freeformByQuestionId[question.id]?.trim() ?? "";
        if (text) labels.push(`Other: ${text}`);
      }
      if (labels.length > 0) {
        next[question.id] = isMultiple ? { kind: "options", labels } : { kind: "option", label: labels[0] ?? "" };
      }
    }
    return next;
  }, [freeformByQuestionId, request.questions, selectedByQuestionId]);

  const questionCount = request.questions.length;
  const hasMultipleQuestions = questionCount > 1;
  const boundedQuestionIndex = Math.min(currentQuestionIndex, Math.max(questionCount - 1, 0));
  const currentQuestion = request.questions[boundedQuestionIndex] ?? null;
  const hasPendingAttachments = pendingFiles.length > 0;
  const answerAttachmentsText = pendingFiles.length === 1 ? "See attached file." : "See attached files.";
  const answersWithAttachmentFallback = useMemo(() => {
    if (!hasPendingAttachments) return answers;
    const next = { ...answers };
    for (const question of request.questions) {
      if (next[question.id]) continue;
      const selected = selectedByQuestionId[question.id] ?? [];
      if (selected.includes("__other")) {
        next[question.id] = question.selectionMode === "multiple"
          ? { kind: "options", labels: [`Other: ${answerAttachmentsText}`] }
          : { kind: "freeform", text: answerAttachmentsText };
      }
    }
    return next;
  }, [answerAttachmentsText, answers, hasPendingAttachments, request.questions, selectedByQuestionId]);
  const currentAnswer = currentQuestion ? answersWithAttachmentFallback[currentQuestion.id] : null;
  const canSubmit = request.questions.every((question) => Boolean(answersWithAttachmentFallback[question.id]));

  const moveToNextQuestion = (fromIndex: number) => {
    if (!hasMultipleQuestions) return;
    if (fromIndex < questionCount - 1) {
      setDraftState((current) => ({
        ...current,
        currentQuestionIndex: fromIndex + 1,
        reviewingAnswers: false,
      }));
      return;
    }
    setDraftState((current) => ({ ...current, reviewingAnswers: true }));
  };

  const answerText = (answer: AskUserAnswerValue | undefined) =>
    answer?.kind === "freeform" ? answer.text : answer?.kind === "options" ? answer.labels.join(", ") : answer?.label ?? "Not answered";

  const selectOption = (question: ChatAskUserQuestion, index: number, optionId: string) => {
    const isMultiple = question.selectionMode === "multiple";
    setDraftState((current) => {
      const existing = current.selectedByQuestionId[question.id] ?? [];
      if (!isMultiple) {
        return {
          ...current,
          selectedByQuestionId: {
            ...current.selectedByQuestionId,
            [question.id]: [optionId],
          },
        };
      }
      const nextSelection = existing.includes(optionId)
        ? existing.filter((entry) => entry !== optionId)
        : [...existing, optionId];
      return {
        ...current,
        selectedByQuestionId: {
          ...current.selectedByQuestionId,
          [question.id]: nextSelection,
        },
      };
    });
    if (!isMultiple && optionId !== "__other") {
      moveToNextQuestion(index);
    }
  };

  return (
    <div
      data-testid="chat-ask-user-panel"
      onPasteCapture={onPasteAttachment}
      {...fileDropTargetProps}
      className={cn(
        "relative rounded-[var(--radius-lg)] border border-[color:color-mix(in_oklab,var(--accent-base)_35%,var(--border))] bg-[color:color-mix(in_oklab,var(--accent-soft)_28%,var(--surface-elevated))] p-3 shadow-[var(--shadow-sm)]",
        fileDragActive && "ring-2 ring-[color:var(--accent-base)] ring-offset-2 ring-offset-background",
      )}
    >
      {fileDragActive ? <ChatComposerFileDropOverlay /> : null}
      {checking ? (
        <div role="status" className="mb-2 text-sm text-muted-foreground">
          Checking the previous message before sending. Your answers and attachments are preserved.
        </div>
      ) : null}
      {hasMultipleQuestions ? (
        <div className="mb-2 flex items-center justify-between gap-3 text-xs text-muted-foreground">
          <span>{reviewingAnswers ? "Review answers" : `Question ${boundedQuestionIndex + 1} of ${questionCount}`}</span>
          <span>{Object.keys(answersWithAttachmentFallback).length}/{questionCount} answered</span>
        </div>
      ) : null}

      {reviewingAnswers ? (
        <section data-testid="chat-ask-user-content" className="min-w-0">
          <div className="text-sm font-medium text-foreground">Review answers</div>
          <div
            data-testid="chat-ask-user-review-scroll"
            className="scrollbar-auto-hide mt-2 max-h-[min(48dvh,28rem)] space-y-2 overflow-y-auto overscroll-contain pr-1"
          >
            {request.questions.map((question, index) => {
              const answer = answersWithAttachmentFallback[question.id];
              return (
                <button
                  key={question.id}
                  type="button"
                  className="flex w-full min-w-0 items-start justify-between gap-3 rounded-[var(--radius-md)] px-2 py-1.5 text-left text-sm hover:bg-[color:var(--surface-active)]"
                  disabled={disabled}
                  onClick={() => {
                    setDraftState((current) => ({
                      ...current,
                      currentQuestionIndex: index,
                      reviewingAnswers: false,
                    }));
                  }}
                >
                  <span className="min-w-0">
                    <span className="block truncate font-medium text-foreground">{askUserQuestionTitle(question)}</span>
                    <span className="mt-0.5 block whitespace-pre-wrap break-words text-muted-foreground">
                      {answerText(answer)}
                    </span>
                  </span>
                  <span className="shrink-0 text-xs text-muted-foreground">Edit</span>
                </button>
              );
            })}
          </div>
        </section>
      ) : currentQuestion ? (
        <section
          key={currentQuestion.id}
          data-testid="chat-ask-user-content"
          className="min-w-0"
        >
          <div className="text-sm font-medium text-foreground">
            {askUserQuestionTitle(currentQuestion)}
          </div>
          {currentQuestion.header && currentQuestion.header !== currentQuestion.question ? (
            <div className="mt-1 text-xs text-muted-foreground">{currentQuestion.question}</div>
          ) : null}
          <div className="mt-2 grid gap-1.5">
            {currentQuestion.options.map((option) => {
              const selected = selectedByQuestionId[currentQuestion.id] ?? [];
              const isMultiple = currentQuestion.selectionMode === "multiple";
              const active = selected.includes(option.id);
              return (
                <button
                  key={option.id}
                  type="button"
                  className={cn(
                    "flex w-full items-start gap-2 rounded-[var(--radius-md)] border px-3 py-2 text-left text-sm transition-colors",
                    active
                      ? "border-[color:var(--accent-base)] bg-[color:color-mix(in_oklab,var(--accent-soft)_62%,transparent)] text-foreground"
                      : "border-border bg-background/70 text-foreground hover:bg-[color:var(--surface-active)]",
                  )}
                  aria-pressed={active}
                  disabled={disabled}
                  onClick={() => selectOption(currentQuestion, boundedQuestionIndex, option.id)}
                >
                  <span
                    className={cn(
                      "mt-0.5 flex h-4 w-4 shrink-0 items-center justify-center border",
                      isMultiple ? "rounded-[4px]" : "rounded-full",
                      active ? "border-[color:var(--accent-base)] bg-[color:var(--accent-base)] text-primary-foreground" : "border-border",
                    )}
                    aria-hidden
                  >
                    {active ? <CheckCircle2 className="h-3 w-3" /> : null}
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="flex min-w-0 flex-wrap items-center gap-1.5">
                      <span className="font-medium">{option.label}</span>
                      {option.recommended ? (
                        <span className="rounded-full bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground">
                          Recommended
                        </span>
                      ) : null}
                    </span>
                    {option.description ? (
                      <span className="mt-0.5 block text-xs leading-5 text-muted-foreground">
                        {option.description}
                      </span>
                    ) : null}
                  </span>
                </button>
              );
            })}
            {/* Freeform feedback is always available; keep allowFreeform only for legacy payload compatibility. */}
            <>
              <button
                type="button"
                className={cn(
                  "flex w-full items-center gap-2 rounded-[var(--radius-md)] border px-3 py-2 text-left text-sm transition-colors",
                  (selectedByQuestionId[currentQuestion.id] ?? []).includes("__other")
                    ? "border-[color:var(--accent-base)] bg-[color:color-mix(in_oklab,var(--accent-soft)_62%,transparent)]"
                    : "border-border bg-background/70 hover:bg-[color:var(--surface-active)]",
                )}
                aria-pressed={(selectedByQuestionId[currentQuestion.id] ?? []).includes("__other")}
                disabled={disabled}
                onClick={() => selectOption(currentQuestion, boundedQuestionIndex, "__other")}
              >
                <span
                  className={cn(
                    "flex h-4 w-4 shrink-0 items-center justify-center border",
                    currentQuestion.selectionMode === "multiple" ? "rounded-[4px]" : "rounded-full",
                    (selectedByQuestionId[currentQuestion.id] ?? []).includes("__other") ? "border-[color:var(--accent-base)] bg-[color:var(--accent-base)] text-primary-foreground" : "border-border",
                  )}
                  aria-hidden
                >
                  {(selectedByQuestionId[currentQuestion.id] ?? []).includes("__other") ? <CheckCircle2 className="h-3 w-3" /> : null}
                </span>
                <span className="font-medium text-foreground">Other</span>
              </button>
            </>
          </div>
          {(selectedByQuestionId[currentQuestion.id] ?? []).includes("__other") ? (
            <div className="mt-2 space-y-2">
              <Textarea
                value={freeformByQuestionId[currentQuestion.id] ?? ""}
                disabled={disabled}
                onChange={(event) => setDraftState((current) => ({
                  ...current,
                  freeformByQuestionId: {
                    ...current.freeformByQuestionId,
                    [currentQuestion.id]: event.target.value,
                  },
                }))}
                placeholder="Type your answer..."
                className="min-h-20 max-h-[min(38dvh,22rem)] resize-y overflow-y-auto rounded-[var(--radius-md)] bg-background text-sm"
              />
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={disabled}
                  onClick={onAddAttachment}
                  className="h-8 gap-1.5 px-2.5 text-xs"
                >
                  <Paperclip className="h-3.5 w-3.5" />
                  Attach
                </Button>
                {hasPendingAttachments ? (
                  <div data-testid="chat-ask-user-pending-attachments" className="flex min-w-0 flex-wrap gap-2">
                    {pendingFiles.map((file) => {
                      const fileKey = pendingAttachmentKey(file);
                      return (
                        <div key={fileKey} data-testid="chat-ask-user-pending-attachment" className="max-w-full">
                          <PendingAttachmentPreview
                            file={file}
                            onRemove={disabled ? undefined : () => onRemovePendingFile(fileKey)}
                          />
                        </div>
                      );
                    })}
                  </div>
                ) : null}
              </div>
            </div>
          ) : null}
        </section>
      ) : null}

      {!(selectedByQuestionId[currentQuestion?.id ?? ""] ?? []).includes("__other") && hasPendingAttachments ? (
        <div data-testid="chat-ask-user-pending-attachments" className="mt-3 flex min-w-0 flex-wrap gap-2">
          {pendingFiles.map((file) => {
            const fileKey = pendingAttachmentKey(file);
            return (
              <div key={fileKey} data-testid="chat-ask-user-pending-attachment" className="max-w-full">
                <PendingAttachmentPreview
                  file={file}
                  onRemove={disabled ? undefined : () => onRemovePendingFile(fileKey)}
                />
              </div>
            );
          })}
        </div>
      ) : null}

      <div className="mt-3 flex items-center justify-between gap-2">
        {hasMultipleQuestions ? (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            disabled={disabled || (!reviewingAnswers && boundedQuestionIndex === 0)}
            onClick={() => {
              if (reviewingAnswers) {
                setDraftState((current) => ({
                  ...current,
                  currentQuestionIndex: questionCount - 1,
                  reviewingAnswers: false,
                }));
                return;
              }
              setDraftState((current) => ({
                ...current,
                currentQuestionIndex: Math.max(current.currentQuestionIndex - 1, 0),
              }));
            }}
          >
            Back
          </Button>
        ) : (
          <span aria-hidden />
        )}
        {hasMultipleQuestions && !reviewingAnswers ? (
          <Button
            type="button"
            size="sm"
            disabled={disabled || !currentAnswer}
            onClick={() => moveToNextQuestion(boundedQuestionIndex)}
          >
            {boundedQuestionIndex === questionCount - 1 ? "Review answers" : "Next"}
          </Button>
        ) : (
          <Button
            type="button"
            size="sm"
            disabled={disabled || submitDisabled || !canSubmit}
            onClick={() => {
              onSubmit(formatAskUserAnswerMessage(request, answersWithAttachmentFallback));
            }}
          >
            Submit answer
          </Button>
        )}
      </div>
    </div>
  );
}

export function ChatMessageItem({
  conversation,
  message,
  agents,
  currentUserId,
  currentUserAvatarUrl,
  issueProposalOverride,
  decisionNote,
  onDecisionNoteChange,
  decisionNoteMentions,
  onDecisionNoteMentionQueryChange,
  onDecisionNoteInlineTokenClick,
  onApprovalAction,
  onIssueProposalChange,
  onResolveOperationProposal,
  onConvertToIssue,
  actionPending,
  onCopyMessageText,
  onForkMessage,
  onEditUserMessage,
  onRetryFailedMessage,
  canRefreshAssistantMessage = false,
  onRefreshAssistantMessage,
  onOpenFile,
  onMarkdownLinkClick,
  onSelectResponseAnnotation,
  onResponseAnnotationsExpanded,
  unlocatableResponseAnnotationId,
  responseAnnotations = [],
  onEditResponseAnnotation,
  turnBranchControls,
  skillReferences,
  inlineEdit,
  answered,
  askUserAnswer,
  animateAskUserAnswer,
  issueCreatedMessage,
  localizeText = (text) => text,
}: {
  conversation: ChatConversation;
  message: ChatMessage;
  agents: Agent[] | undefined;
  currentUserId?: string | null;
  currentUserAvatarUrl?: string | null;
  issueProposalOverride?: Record<string, unknown>;
  decisionNote: string;
  onDecisionNoteChange: (value: string) => void;
  decisionNoteMentions: MentionOption[];
  onDecisionNoteMentionQueryChange: (query: string | null) => void;
  onDecisionNoteInlineTokenClick: MarkdownEditorProps["onInlineTokenClick"];
  onApprovalAction: (approvalId: string, action: ApprovalAction, messageId: string) => void;
  onIssueProposalChange?: (messageId: string, nextProposal: Record<string, unknown>) => void;
  onResolveOperationProposal: (messageId: string, action: ChatOperationProposalDecisionAction, decisionNote: string) => void;
  onConvertToIssue: (message: ChatMessage) => void;
  actionPending: boolean;
  onCopyMessageText: (text: string) => void | Promise<void>;
  onForkMessage?: (message: ChatMessage) => void;
  onEditUserMessage?: (message: ChatMessage) => void;
  onRetryFailedMessage?: (message: ChatMessage) => void;
  canRefreshAssistantMessage?: boolean;
  onRefreshAssistantMessage?: (message: ChatMessage) => void;
  onOpenFile: (targetPath: string) => void;
  onMarkdownLinkClick?: MarkdownLinkClickHandler;
  onSelectResponseAnnotation?: (annotation: ChatInlineAnnotation, ordinal: number) => void;
  onResponseAnnotationsExpanded?: (
    annotations: ChatInlineAnnotation[],
    expanded: boolean,
  ) => void;
  unlocatableResponseAnnotationId?: string | null;
  responseAnnotations?: Array<ChatInlineAnnotationInput & { ordinal?: number }>;
  onEditResponseAnnotation?: (
    annotationId: string,
    anchor: HTMLButtonElement,
  ) => void;
  skillReferences: MarkdownSkillReferencePreview[];
  inlineEdit?: {
    draft: string;
    canSubmitWithoutBody?: boolean;
    disabled: boolean;
    mentions: MentionOption[];
    surfaceRef: RefObject<HTMLDivElement | null>;
    editorRef: RefObject<MarkdownEditorRef | null>;
    onChange: (value: string) => void;
    onSubmit: () => void;
    onCancel: () => void;
    onMentionQueryChange: (query: string | null) => void;
    onInlineTokenClick: MarkdownEditorProps["onInlineTokenClick"];
  } | null;
  answered?: boolean;
  askUserAnswer?: AskUserAnswerRecord | null;
  animateAskUserAnswer?: boolean;
  issueCreatedMessage?: ChatMessage | null;
  turnBranchControls?: ChatTurnBranchControls | null;
  localizeText?: (text: string) => string;
}) {
  const assistantAnnotationSourceRef = useRef<HTMLDivElement>(null);
  if (message.kind === "issue_proposal" || message.kind === "operation_proposal") {
    return (
      <ProposalCard
        conversation={conversation}
        message={message}
        agents={agents}
        currentUserId={currentUserId}
        currentUserAvatarUrl={currentUserAvatarUrl}
        issueProposalOverride={issueProposalOverride}
        onIssueProposalChange={onIssueProposalChange}
        decisionNote={decisionNote}
        onDecisionNoteChange={onDecisionNoteChange}
        decisionNoteMentions={decisionNoteMentions}
        onDecisionNoteMentionQueryChange={onDecisionNoteMentionQueryChange}
        onDecisionNoteInlineTokenClick={onDecisionNoteInlineTokenClick}
        onApprovalAction={onApprovalAction}
        onResolveOperationProposal={onResolveOperationProposal}
        onConvertToIssue={onConvertToIssue}
        actionPending={actionPending}
        skillReferences={skillReferences}
        onMarkdownLinkClick={onMarkdownLinkClick}
        issueCreatedMessage={issueCreatedMessage}
      />
    );
  }

  const askUserRequest = askUserRequestFromMessage(message);
  if (askUserRequest) {
    return (
      <AskUserHistoryRecord
        message={message}
        request={askUserRequest}
        answered={answered ?? false}
        conversation={conversation}
        agents={agents}
        skillReferences={skillReferences}
        onMarkdownLinkClick={onMarkdownLinkClick}
      />
    );
  }

  if (message.role === "system") {
    const SystemMessageIcon = isAutomationSystemMessage(message) ? Repeat : CheckCircle2;

    return (
      <div className="chat-system-pill rounded-[calc(var(--radius-sm)+2px)] px-4 py-2 text-sm transition-all duration-200">
        <div className="flex items-center gap-2">
          <SystemMessageIcon className="h-4 w-4 text-[color:var(--accent-strong)]" aria-hidden />
          <ChatSystemMessageBody
            message={message}
            skillReferences={skillReferences}
            onMarkdownLinkClick={onMarkdownLinkClick}
          />
        </div>
      </div>
    );
  }

  const isUser = message.role === "user";
  if (shouldHideSteerFallbackAssistantBubble(message)) return null;
  const displayedState = displayedChatMessageState(message);
  const isFailedAssistantMessage = !isUser && displayedState === "failed";
  const inlineAnnotations = isUser
    ? chatInlineAnnotationsFromStructuredPayload(message.structuredPayload)
    : [];
  const inlineAnnotationAttachmentIds = new Set(
    inlineAnnotations.flatMap((annotation) => annotation.attachmentIds),
  );
  const statusLabel = !isUser && displayedState !== "interrupted"
    ? localizeText(assistantStateLabel(displayedState) ?? "") || null
    : null;
  const inlineVisualAttachmentIds = new Set([...chatInlineVisualMappingsFromStructuredPayload(message.structuredPayload), ...rudderInlineVisualMappingsFromStructuredPayload(message.structuredPayload)].filter((mapping) => mapping.status === "ready").map((mapping) => mapping.attachmentId));
  const visibleMessageAttachments = message.attachments.filter(
    (attachment) => (
      !inlineVisualAttachmentIds.has(attachment.id)
      && !inlineAnnotationAttachmentIds.has(attachment.id)
    ),
  );
  const recoverableFailure = displayedState === "failed" ? recoverableFailureFromMessage(message) : null;
  const canRetryFailed = Boolean(onRetryFailedMessage) && canRetryFailedChatMessage(message);
  const failedMessageTitle = recoverableFailure?.phase === "runtime_boot" || recoverableFailure?.action === "repair_runtime"
    ? "Runtime unavailable"
    : "Response failed";
  const isEmptyStreamingAssistant = !isUser && displayedState === "streaming" && message.body.trim().length === 0;
  const canAnnotateAssistantBody = !isUser
    && !isFailedAssistantMessage
    && message.kind === "message"
    && !message.supersededAt
    && message.body.trim().length > 0
    && (message.status === "completed" || message.status === "stopped" || message.status === "failed");
  const assistantResponseAnnotations = responseAnnotations.filter((annotation) => (
    annotation.surface === "assistant_body"
    && annotation.sourceMessageId === message.id
  ));
  const canShowAssistantMessageActions = !isUser
    && !isFailedAssistantMessage
    && message.status !== "stopped";
  const isInlineEditing = isUser && Boolean(inlineEdit);
  const hasVisibleUserMessageContent = message.body.trim().length > 0
    || visibleMessageAttachments.length > 0;
  const visibleAssistantBody = isUser ? message.body : visibleInterruptedChatMessageBody(message);
  const hideInterruptedPlaceholder = !isUser
    && canContinueInterruptedChatMessage(message)
    && visibleAssistantBody.trim().length === 0
    && visibleMessageAttachments.length === 0;

  if (hideInterruptedPlaceholder) return null;

  if (!isUser) {
    return (
      <div data-testid="chat-assistant-message" data-message-id={message.id} className="flex justify-start transition-all duration-200">
        <div data-message-highlight-target="true" className="group w-full max-w-3xl px-1 py-1">
          <ChatAssistantAttributionRow
            replyingAgentId={message.replyingAgentId ?? null}
            conversation={conversation}
            agents={agents}
          />
          {statusLabel && !isEmptyStreamingAssistant ? (
            <div className="mb-2 flex items-center gap-2">
              <span className={cn("rounded-full px-2 py-0.5 text-[10px]", statusChipClassName(displayedState))}>
                {statusLabel}
              </span>
            </div>
          ) : null}
          {displayedState === "failed" ? (
            <div
              className="mb-3 flex max-w-[72ch] flex-wrap items-start gap-3 rounded-[var(--radius-lg)] border border-destructive/30 bg-destructive/10 px-3 py-2.5 text-destructive"
            >
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden />
              <div className="min-w-0 flex-1" role="alert" aria-live="assertive">
                <div className="text-sm font-semibold leading-5">{failedMessageTitle}</div>
                <div className="mt-0.5 text-xs leading-5 text-destructive/85">
                  {recoverableFailure?.message ?? "This assistant response failed before it completed."}
                </div>
                {recoverableFailure ? (
                  <div className="mt-1 flex flex-wrap gap-x-2 gap-y-1 text-[11px] leading-4 text-destructive/75">
                    <span>Code {recoverableFailure.code}</span>
                    {recoverableFailure.runId ? <span>Run {recoverableFailure.runId.slice(0, 8)}</span> : null}
                  </div>
                ) : null}
              </div>
              <ChatFailedMessageActions
                message={message}
                conversation={conversation}
                agents={agents}
                canRetry={canRetryFailed}
                onRetry={onRetryFailedMessage}
              />
            </div>
          ) : null}
          {!isFailedAssistantMessage ? (
            isEmptyStreamingAssistant ? (
              <div className="max-w-[72ch] text-[15px] leading-7 text-foreground">
                <TextDots text={localizeText("Thinking")} className="text-muted-foreground" />
              </div>
            ) : (
              <div
                ref={assistantAnnotationSourceRef}
                {...(canAnnotateAssistantBody ? {
                  [CHAT_ANNOTATION_SOURCE_ATTRIBUTE]: `assistant:${message.id}`,
                  [CHAT_ANNOTATION_BLOCK_ATTRIBUTE]: message.id,
                  "data-annotation-surface": "assistant_body",
                  "data-message-id": message.id,
                } : {})}
                className="relative"
              >
                <ChatLongMessageBody
                  body={visibleAssistantBody}
                  message={message}
                  skillReferences={skillReferences}
                  onMarkdownLinkClick={onMarkdownLinkClick}
                  className="max-w-[72ch] text-[15px] leading-7 text-foreground"
                />
                <AnchoredResponseAnnotationMarkers
                  sourceRootRef={assistantAnnotationSourceRef}
                  source={visibleAssistantBody}
                  annotations={assistantResponseAnnotations}
                  onActivate={onEditResponseAnnotation}
                />
              </div>
            )
          ) : null}
          <ChatRichReferences
            message={message}
            currentUserId={currentUserId}
            currentUserAvatarUrl={currentUserAvatarUrl}
          />
          <ChatAttachmentList
            attachments={visibleMessageAttachments}
            onOpenFile={onOpenFile}
          />
          {!isEmptyStreamingAssistant && !isFailedAssistantMessage ? (
            <div
              className={cn(
                "mt-2 flex h-7 items-center gap-1 text-muted-foreground",
                chatMessageHoverBarClass,
              )}
            >
              <HoverTimestampLabel
                date={message.createdAt}
                label={relativeTime(message.createdAt)}
                className="text-[11px] tracking-normal"
              />
              {canShowAssistantMessageActions ? (
                <CopyMessageButton onClick={() => void onCopyMessageText(visibleAssistantBody)} />
              ) : null}
              {canShowAssistantMessageActions && onRefreshAssistantMessage && canRefreshAssistantMessage ? (
                <TooltipProvider>
                  <Tooltip>
                    <TooltipTrigger asChild>
                      <button
                        type="button"
                        className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-md hover:bg-[color:var(--surface-active)] hover:text-foreground"
                        aria-label="Refresh answer"
                        onClick={() => onRefreshAssistantMessage(message)}
                      >
                        <RefreshCcw className="h-4 w-4" />
                      </button>
                    </TooltipTrigger>
                    <TooltipContent side="top" sideOffset={8}>
                      Refresh answer
                    </TooltipContent>
                  </Tooltip>
                </TooltipProvider>
              ) : null}
              {canShowAssistantMessageActions && onForkMessage && message.status !== "streaming" ? (
                <button
                  type="button"
                  className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-md hover:bg-[color:var(--surface-active)] hover:text-foreground"
                  aria-label="Fork from here"
                  title="Fork from here"
                  onClick={() => onForkMessage(message)}
                >
                  <GitFork className="h-4 w-4" />
                </button>
              ) : null}
            </div>
          ) : null}
        </div>
      </div>
    );
  }

  return (
    <div data-testid="chat-user-message-turn" data-message-id={message.id} className="flex justify-end transition-all duration-200">
      <div
        data-testid="chat-user-message"
        data-message-id={message.id}
        className={cn("group flex flex-col items-end text-left", isInlineEditing ? "w-full max-w-full" : "max-w-[82%]")}
      >
        <SentResponseAnnotationsCard
          annotations={inlineAnnotations}
          attachments={message.attachments}
          onSelect={onSelectResponseAnnotation}
          onExpandedChange={(expanded) => onResponseAnnotationsExpanded?.(
            inlineAnnotations,
            expanded,
          )}
          unlocatableAnnotationId={unlocatableResponseAnnotationId}
          className="mb-2"
        />
        {isInlineEditing && inlineEdit ? (
          <div
            ref={inlineEdit.surfaceRef}
            data-testid="chat-inline-message-editor"
            data-message-highlight-target="true"
            className="chat-message-user w-full max-w-[min(100%,88ch)] rounded-[var(--radius-xl)] px-4 py-3 shadow-[var(--shadow-sm)]"
          >
            <MarkdownEditor
              ref={inlineEdit.editorRef}
              value={inlineEdit.draft}
              onChange={inlineEdit.onChange}
              mentions={inlineEdit.mentions}
              onMentionQueryChange={inlineEdit.onMentionQueryChange}
              submitShortcut="enter"
              onInlineTokenClick={inlineEdit.onInlineTokenClick}
              plainText
              bordered={false}
              placeholder="Edit message"
              className="rounded-[var(--radius-md)] bg-transparent"
              contentClassName="min-h-[96px] bg-transparent text-[15px] leading-7 text-foreground"
              onSubmit={() => {
                if (!inlineEdit.disabled) {
                  inlineEdit.onSubmit();
                }
              }}
            />
            {visibleMessageAttachments.length > 0 ? (
              <div className="mt-2">
                <ChatAttachmentList
                  attachments={visibleMessageAttachments}
                  onOpenFile={onOpenFile}
                />
              </div>
            ) : null}
            <div className="mt-3 flex items-center justify-end gap-2">
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={inlineEdit.onCancel}
              >
                Cancel
              </Button>
              <Button
                type="button"
                size="sm"
                disabled={
                  inlineEdit.disabled
                  || (
                    inlineEdit.draft.trim().length === 0
                    && !inlineEdit.canSubmitWithoutBody
                  )
                }
                onClick={inlineEdit.onSubmit}
              >
                Send
              </Button>
            </div>
          </div>
        ) : askUserAnswer ? (
          <AskUserAnswerBubble answer={askUserAnswer} animate={animateAskUserAnswer} />
        ) : hasVisibleUserMessageContent ? (
          <div
            data-testid="chat-user-message-bubble"
            data-message-highlight-target="true"
            className="chat-message-user w-fit max-w-[min(100%,72ch)] rounded-[var(--radius-xl)] px-4 py-3 shadow-[var(--shadow-sm)]"
          >
            <ChatUserPlainTextBody
              body={message.body}
              skillReferences={skillReferences}
              onMarkdownLinkClick={onMarkdownLinkClick}
              className="text-[15px] leading-[1.6]"
            />
            <ChatAttachmentList
              attachments={visibleMessageAttachments}
              onOpenFile={onOpenFile}
            />
          </div>
        ) : null}
        {askUserAnswer && visibleMessageAttachments.length > 0 ? (
          <ChatAttachmentList
            attachments={visibleMessageAttachments}
            onOpenFile={onOpenFile}
          />
        ) : null}
        <div
          data-testid="chat-user-message-toolbar"
          className={cn(
            "mt-1 flex h-7 items-center justify-end gap-1 text-muted-foreground",
            isInlineEditing ? "invisible pointer-events-none" : chatMessageHoverBarClass,
          )}
        >
          <CopyMessageButton onClick={() => void onCopyMessageText(message.body)} />
          {onEditUserMessage ? (
            <button
              type="button"
              className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-md hover:bg-[color:var(--surface-active)] hover:text-foreground"
              aria-label="Edit message"
              onClick={() => onEditUserMessage(message)}
            >
              <Pencil className="h-4 w-4" />
            </button>
          ) : null}
          {turnBranchControls ? <ChatTurnBranchSelector controls={turnBranchControls} /> : null}
          <HoverTimestampLabel
            date={message.createdAt}
            label={relativeTime(message.createdAt)}
            className="px-1 text-[11px] tracking-normal"
          />
        </div>
      </div>
    </div>
  );
}

export function OptimisticUserDraftItem({
  body,
  files = [],
  createdAt,
  onCopyMessageText,
  onEditDraftOnly,
  skillReferences,
  onMarkdownLinkClick,
  askUserAnswer,
  animateAskUserAnswer,
  turnBranchControls,
}: {
  body: string;
  files?: File[];
  createdAt: Date;
  onCopyMessageText: (text: string) => void | Promise<void>;
  onEditDraftOnly: (text: string) => void;
  skillReferences: MarkdownSkillReferencePreview[];
  onMarkdownLinkClick?: MarkdownLinkClickHandler;
  askUserAnswer?: AskUserAnswerRecord | null;
  animateAskUserAnswer?: boolean;
  turnBranchControls?: ChatTurnBranchControls | null;
}) {
  const hasVisibleUserMessageContent = body.trim().length > 0 || files.length > 0;
  const pendingAttachmentPreview = files.length > 0 ? (
    <div
      data-testid="chat-optimistic-attachments"
      className="mt-2 flex max-w-full flex-wrap gap-2"
    >
      {files.map((file) => {
        const fileKey = pendingAttachmentKey(file);
        return (
          <div key={fileKey} data-testid="chat-optimistic-attachment" className="max-w-full">
            <PendingAttachmentPreview file={file} />
          </div>
        );
      })}
    </div>
  ) : null;

  return (
    <div className="flex justify-end transition-all duration-200">
      <div className="group flex max-w-[82%] flex-col items-end text-left">
        {askUserAnswer ? (
          <AskUserAnswerBubble answer={askUserAnswer} animate={animateAskUserAnswer} />
        ) : hasVisibleUserMessageContent ? (
          <div
            data-testid="chat-user-message-bubble"
            className="chat-message-user w-fit max-w-[min(100%,72ch)] rounded-[var(--radius-xl)] px-4 py-3 shadow-[var(--shadow-sm)]"
          >
            {body.trim().length > 0 ? (
              <ChatLongMessageBody
                body={body}
                skillReferences={skillReferences}
                onMarkdownLinkClick={onMarkdownLinkClick}
                className="text-[15px] leading-7"
              />
            ) : null}
            {pendingAttachmentPreview}
          </div>
        ) : null}
        {askUserAnswer ? pendingAttachmentPreview : null}
        <div
          className={cn(
            "mt-1 flex h-7 items-center justify-end gap-1 text-muted-foreground",
            chatMessageHoverBarClass,
          )}
        >
          <CopyMessageButton onClick={() => void onCopyMessageText(body)} />
          <button
            type="button"
            className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-md hover:bg-[color:var(--surface-active)] hover:text-foreground"
            aria-label="Edit draft"
            onClick={() => onEditDraftOnly(body)}
          >
            <Pencil className="h-4 w-4" />
          </button>
          {turnBranchControls ? <ChatTurnBranchSelector controls={turnBranchControls} /> : null}
          <HoverTimestampLabel
            date={createdAt}
            label={relativeTime(createdAt)}
            className="px-1 text-[11px] tracking-normal"
          />
        </div>
      </div>
    </div>
  );
}

export function ChatMessagesLoadingState() {
  return (
    <div className="flex flex-col gap-5 pb-2" role="status" aria-label="Chat messages loading">
      <div className="flex justify-end">
        <div className="chat-message-user w-fit max-w-[min(100%,72ch)] rounded-[var(--radius-xl)] px-4 py-3 shadow-[var(--shadow-sm)]">
          <div className="space-y-2">
            <Skeleton className="ml-auto h-4 w-[min(18rem,62vw)]" />
            <Skeleton className="ml-auto h-4 w-[min(13rem,48vw)]" />
          </div>
        </div>
      </div>
      <div className="flex justify-start">
        <div className="w-full max-w-3xl rounded-[var(--radius-xl)] px-1 py-4">
          <div className="space-y-2">
            <Skeleton className="h-4 w-[92%]" />
            <Skeleton className="h-4 w-[84%]" />
            <Skeleton className="h-4 w-[76%]" />
          </div>
        </div>
      </div>
    </div>
  );
}

function transcriptSummaryDurationMs(
  summary: NonNullable<ChatMessage["transcriptSummary"]>,
  streamingActive = false,
) {
  if (!summary.startedAt) return null;
  const start = Date.parse(summary.startedAt);
  const end = streamingActive ? Date.now() : summary.endedAt ? Date.parse(summary.endedAt) : Date.now();
  if (!Number.isFinite(start) || !Number.isFinite(end)) return null;
  return Math.max(0, end - start);
}

export function LazyStreamTranscriptItem({
  summary,
  state,
  generationTerminalReason,
  loading,
  onLoad,
  localizeText = (text) => text,
}: {
  summary: NonNullable<ChatMessage["transcriptSummary"]>;
  state: ChatStreamDraftState | ChatMessage["status"];
  generationTerminalReason?: string | null;
  loading?: boolean;
  onLoad: () => void;
  localizeText?: (text: string) => string;
}) {
  const streamingActive = state === "streaming" || state === "tool_busy" || state === "finalizing";
  const waitingForNetwork = state === "waiting_for_network";
  const [, setTick] = useState(0);
  useEffect(() => {
    if (!streamingActive) return;
    const timer = window.setInterval(() => setTick((value) => value + 1), 1_000);
    return () => window.clearInterval(timer);
  }, [streamingActive]);
  const durationMs = transcriptSummaryDurationMs(summary, streamingActive);
  const displayedState = displayedChatMessageState({ role: "assistant", status: state as ChatMessage["status"], generationTerminalReason });
  const statusHint =
    waitingForNetwork
      ? localizeText("Waiting for network")
      : displayedState === "failed"
      ? localizeText("Stopped with errors")
      : displayedState === "stopped"
        ? localizeText("Stopped")
        : "";

  return (
    <div data-testid="chat-transcript-item" className="flex min-w-0 justify-start transition-all duration-200">
      <div className="w-full min-w-0 max-w-3xl px-1 py-1">
        <div className="flex items-center gap-3">
          <div className="h-px min-w-[1rem] flex-1 bg-border/45" aria-hidden />
          <button
            type="button"
            className="flex max-w-[min(100%,90%)] shrink-0 items-center gap-1.5 text-[12px] text-muted-foreground transition-colors hover:text-foreground disabled:cursor-wait disabled:opacity-70"
            disabled={loading}
            onClick={onLoad}
            aria-expanded={false}
          >
            {loading ? <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin" aria-hidden /> : null}
            <span className="whitespace-nowrap">
              {localizeText(durationMs === null
                ? "Process details"
                : `${streamingActive ? "Working" : "Worked"} for ${formatChatProcessDuration(durationMs)}`)}
            </span>
            {statusHint ? (
              <span className="truncate text-amber-700/90 dark:text-amber-400/85">· {statusHint}</span>
            ) : null}
            <ChevronDown className="h-4 w-4 shrink-0 opacity-60" aria-hidden />
          </button>
          <div className="h-px min-w-[1rem] flex-1 bg-border/45" aria-hidden />
        </div>
      </div>
    </div>
  );
}

export function StreamTranscriptItem({
  entries,
  steerMessages = [],
  state,
  generationTerminalReason,
  streamStartedAt,
  streamEndedAt,
  assistantMessageBody,
  showDeveloperDiagnostics,
  open,
  defaultOpen = false,
  onOpenChange,
  onOpenFile,
  onOpenSkill,
  canOpenSkill,
  onOpenAgent,
  agentDirectory,
  annotationSource,
  sentAnnotationContext,
  localizeText = (text) => text,
}: {
  entries: TranscriptEntry[];
  steerMessages?: ChatMessage[];
  state: ChatStreamDraftState | ChatMessage["status"];
  generationTerminalReason?: string | null;
  streamStartedAt: Date;
  streamEndedAt?: Date | null;
  assistantMessageBody?: string | null;
  showDeveloperDiagnostics?: boolean;
  open?: boolean;
  defaultOpen?: boolean;
  onOpenChange?: (open: boolean) => void;
  onOpenFile?: (targetPath: string, label: string) => void;
  onOpenSkill?: (target: TranscriptSkillTarget) => void;
  canOpenSkill?: (target: TranscriptSkillTarget) => boolean;
  onOpenAgent?: (agent: TranscriptAgentInspection) => void;
  agentDirectory?: TranscriptAgentDirectoryEntry[];
  annotationSource?: {
    sourceConversationId: string;
    sourceMessageId: string;
    annotations?: Array<ChatInlineAnnotationInput & { ordinal?: number }>;
    onActivateAnnotation?: (
      annotationId: string,
      anchor: HTMLButtonElement,
    ) => void;
  };
  sentAnnotationContext?: {
    onSelect?: (annotation: ChatInlineAnnotation, ordinal: number) => void;
    onExpandedChange?: (
      annotations: ChatInlineAnnotation[],
      expanded: boolean,
    ) => void;
    unlocatableAnnotationId?: string | null;
  };
  localizeText?: (text: string) => string;
}) {
  const timelineEntries = useMemo(
    () => mergeNativeSteerTranscriptEntries(entries, steerMessages),
    [entries, steerMessages],
  );
  const streamingActive = state === "streaming" || state === "tool_busy" || state === "finalizing";
  const waitingForNetwork = state === "waiting_for_network";
  const hasSteerInterjection = steerMessages.length > 0;
  const [internalProcessOpen, setInternalProcessOpen] = useState(
    () => streamingActive || defaultOpen || hasSteerInterjection,
  );
  const processOpen = open ?? internalProcessOpen;
  const [tick, setTick] = useState(0);

  useEffect(() => {
    if (!streamingActive) return;
    const id = window.setInterval(() => setTick((n) => n + 1), 500);
    return () => clearInterval(id);
  }, [streamingActive]);

  useEffect(() => {
    if (defaultOpen || hasSteerInterjection) setInternalProcessOpen(true);
  }, [defaultOpen, hasSteerInterjection]);

  const durationMs = useMemo(() => {
    const start = streamStartedAt.getTime();
    const explicitEnd = streamEndedAt?.getTime() ?? 0;
    const end = streamingActive ? Date.now() : Math.max(lastTranscriptAtMs(timelineEntries), explicitEnd);
    return Math.max(0, end - start);
  }, [streamStartedAt, streamEndedAt, streamingActive, timelineEntries, tick]);

  if (timelineEntries.length === 0) return null;

  const displayedState = displayedChatMessageState({ role: "assistant", status: state as ChatMessage["status"], generationTerminalReason });
  const statusHint =
    displayedState === "failed"
      ? localizeText("Stopped with errors")
      : displayedState === "stopped"
        ? localizeText("Stopped")
        : "";

  const showBody = processOpen || streamingActive;

  return (
    <div data-testid="chat-transcript-item" className="flex min-w-0 justify-start transition-all duration-200">
      <div className="w-full min-w-0 py-1">
        <div className="w-full min-w-0 max-w-3xl px-1">
          <div className="flex items-center gap-3">
            <div className="h-px min-w-[1rem] flex-1 bg-border/45" aria-hidden />
            <button
              type="button"
              className={cn(
                "flex max-w-[min(100%,90%)] shrink-0 items-center gap-1.5 text-[12px] text-muted-foreground transition-colors",
                streamingActive ? "cursor-default" : "hover:text-foreground",
              )}
              disabled={streamingActive}
              onClick={() => {
                if (!streamingActive) {
                  const next = !processOpen;
                  if (open === undefined) setInternalProcessOpen(next);
                  onOpenChange?.(next);
                }
              }}
              aria-expanded={showBody}
            >
              {streamingActive ? (
                <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin" aria-hidden />
              ) : null}
              <span className="whitespace-nowrap">
                {localizeText(`${streamingActive ? "Working" : waitingForNetwork ? "Waiting" : "Worked"} for ${formatChatProcessDuration(durationMs)}`)}
              </span>
              {statusHint ? (
                <span className="truncate text-amber-700/90 dark:text-amber-400/85">· {statusHint}</span>
              ) : null}
              {streamingActive ? (
                <ChevronDown className="h-4 w-4 shrink-0 opacity-60" aria-hidden />
              ) : showBody ? (
                <ChevronDown className="h-4 w-4 shrink-0 opacity-60" aria-hidden />
              ) : (
                <ChevronRight className="h-4 w-4 shrink-0 opacity-60" aria-hidden />
              )}
            </button>
            <div className="h-px min-w-[1rem] flex-1 bg-border/45" aria-hidden />
          </div>
        </div>
        <div
          className={cn("mt-3", !showBody && "hidden")}
          aria-hidden={!showBody}
          data-testid="chat-transcript-content"
        >
          <RunTranscriptView
            entries={timelineEntries}
            mode="nice"
            streaming={streamingActive}
            collapseStdout
            presentation="chat"
            showDeveloperDiagnostics={showDeveloperDiagnostics}
            hiddenAssistantMessageText={assistantMessageBody}
            localizeText={localizeText}
            onOpenFile={onOpenFile}
            onOpenSkill={onOpenSkill}
            canOpenSkill={canOpenSkill}
            onOpenAgent={onOpenAgent}
            agentDirectory={agentDirectory}
            annotationSource={annotationSource}
            sentAnnotationContext={sentAnnotationContext}
          />
        </div>
      </div>
    </div>
  );
}

export function AssistantDraftItem({
  body,
  createdAt,
  state,
  replyingAgentId,
  conversation,
  agents,
  onCopyMessageText,
  skillReferences,
  onMarkdownLinkClick,
  localizeText = (text) => text,
}: {
  body: string;
  createdAt: Date;
  state: ChatStreamDraftState;
  replyingAgentId: string | null;
  conversation: ChatConversation;
  agents: Agent[] | undefined;
  onCopyMessageText: (text: string) => void | Promise<void>;
  skillReferences: MarkdownSkillReferencePreview[];
  onMarkdownLinkClick?: MarkdownLinkClickHandler;
  localizeText?: (text: string) => string;
}) {
  const streamingActive = state === "streaming" || state === "tool_busy" || state === "finalizing";
  const waitingForNetwork = state === "waiting_for_network";
  const recoveryRequired = state === "recovery_required";
  const statusLabel = streamingActive ? null : assistantStateLabel(state);

  if (!body.trim() && !streamingActive && !waitingForNetwork && !recoveryRequired) {
    return null;
  }

  return (
    <div className="flex justify-start transition-all duration-200">
      <div className="group w-full max-w-3xl px-1 py-1">
        <ChatAssistantAttributionRow
          replyingAgentId={replyingAgentId}
          conversation={conversation}
          agents={agents}
        />
        {statusLabel ? (
          <div className="mb-2 flex flex-wrap items-center gap-2 text-[11px] text-muted-foreground">
            <span className={cn("rounded-full px-2 py-0.5 text-[10px]", statusChipClassName(state))}>
              {statusLabel}
            </span>
          </div>
        ) : null}
        <div className="max-w-[72ch] text-[15px] leading-7 text-foreground">
          {body.trim() ? (
            <ChatLongMessageBody
              body={body}
              skillReferences={skillReferences}
              onMarkdownLinkClick={onMarkdownLinkClick}
            />
          ) : waitingForNetwork || recoveryRequired ? null : (
            <TextDots text={localizeText("Thinking")} className="text-muted-foreground" />
          )}
        </div>
        {body.trim() ? (
          <div
            className={cn(
              "mt-2 flex h-7 items-center gap-1 text-muted-foreground",
              chatMessageHoverBarClass,
            )}
          >
            <HoverTimestampLabel
              date={createdAt}
              label={relativeTime(createdAt)}
              className="text-[11px] tracking-normal"
            />
            <CopyMessageButton onClick={() => void onCopyMessageText(body)} />
          </div>
        ) : null}
      </div>
    </div>
  );
}
