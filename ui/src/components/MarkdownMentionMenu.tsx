import {
  Boxes,
  FileText,
  Folder,
  MessageSquare,
  Plug,
  Repeat,
} from "lucide-react";
import { useEffect, useMemo, type CSSProperties } from "react";
import { createPortal } from "react-dom";
import { useScrollbarActivityRef } from "../hooks/useScrollbarActivityRef";
import type { MarkdownEditorEngine } from "../lib/markdown-editor-engine";
import { cn, formatDateTime, relativeTime } from "../lib/utils";
import { AgentIcon } from "./AgentIconPicker";
import type { MentionOption } from "./MarkdownEditor";
import { ProjectIcon } from "./ProjectIdentity";
import { StatusIcon } from "./StatusIcon";

interface MarkdownMentionMenuProps {
  activeIndex: number;
  id: string;
  onActiveIndexChange: (index: number) => void;
  onSelect: (option: MentionOption) => void;
  options: MentionOption[];
  placement: "caret" | "container";
  style: CSSProperties;
}

function statusLabel(status: string) {
  return status
    .replace(/_/gu, " ")
    .replace(/\b\w/gu, (character) => character.toUpperCase());
}

function groupLabel(option: MentionOption, engine: MarkdownEditorEngine) {
  if (engine === "legacy" && option.kind === "plugin") return "Plugins";
  if (option.kind === "skill") return "Skills";
  if (option.kind === "project") return "Projects";
  if (option.kind === "issue") return "Issues";
  if (option.kind === "chat") return "Chats";
  if (
    option.kind === "library_doc"
    || (engine === "codemirror" && option.kind === "library_entry")
    || option.kind === "library_file"
    || option.kind === "library_directory"
  ) {
    return "Library";
  }
  return "Agents";
}

interface OptionProps {
  option: MentionOption;
  engine: MarkdownEditorEngine;
}

function OptionIcon({ option, engine }: OptionProps) {
  if (engine === "legacy" && option.kind === "plugin") {
    return <Plug className="h-4 w-4 shrink-0 text-[#2f80ed]" />;
  }
  if (engine !== "codemirror" && option.kind === "library_doc") {
    return <Boxes className="h-4 w-4 shrink-0 text-muted-foreground" />;
  }
  if (option.kind === "skill") {
    return <Boxes className="h-4 w-4 shrink-0 text-[#2f80ed]" />;
  }
  if (option.kind === "project" && option.projectId) {
    return (
      <ProjectIcon
        color={option.projectColor}
        icon={option.projectIcon}
        size="xs"
      />
    );
  }
  if (option.kind === "issue" && option.issueId) {
    const label = option.issueStatus ? statusLabel(option.issueStatus) : "Issue";
    return (
      <span
        className="inline-flex shrink-0"
        aria-label={`Status: ${label}`}
        title={label}
      >
        <StatusIcon status={option.issueStatus ?? "default"} />
      </span>
    );
  }
  if (engine !== "legacy" && option.kind === "automation") {
    return <Repeat className="h-4 w-4 shrink-0 text-muted-foreground" />;
  }
  if (option.kind === "chat") {
    return <MessageSquare className="h-4 w-4 shrink-0 text-muted-foreground" />;
  }
  if (option.kind === "library_directory") {
    return <Folder className="h-4 w-4 shrink-0 text-muted-foreground" />;
  }
  if (
    option.kind === "library_doc"
    || (engine === "codemirror" && option.kind === "library_entry")
    || option.kind === "library_file"
  ) {
    return <FileText className="h-4 w-4 shrink-0 text-muted-foreground" />;
  }
  return (
    <AgentIcon
      icon={option.agentIcon}
      role={option.agentRole}
      className="h-4 w-4 shrink-0 text-muted-foreground"
    />
  );
}

function OptionContent({ option, containerMenu, engine }: OptionProps & { containerMenu: boolean }) {
  const source = engine === "codemirror";
  const skillDescription = option.skillDescription
    ?? option.skillLocationLabel
    ?? option.skillDisplayName
    ?? (source || containerMenu ? option.name : undefined);
  if (option.kind === "skill" && containerMenu) {
    return (
      <span className="flex min-w-0 flex-1 items-center gap-2">
        <span className="min-w-0 shrink truncate font-medium text-foreground">
          {option.skillDisplayName ?? option.name}
        </span>
        {option.skillCategoryLabel ? (
          <span className="inline-flex shrink-0 items-center rounded-[var(--radius-sm)] border border-border/70 bg-muted/50 px-1.5 py-0.5 text-[11px] leading-none text-muted-foreground">
            {option.skillCategoryLabel}
          </span>
        ) : null}
        <span className="min-w-0 flex-1 truncate text-muted-foreground">
          {skillDescription}
        </span>
      </span>
    );
  }

  const title = engine !== "legacy" && option.kind === "automation"
    ? option.automationTitle ?? option.name
    : option.name;
  if (!source && (
    option.kind === "chat"
    || (option.kind === "issue" && option.issueId)
    || (engine === "milkdown" && option.kind === "automation")
  )) {
    return <div className="min-w-0 flex-1 truncate font-medium text-foreground">{title}</div>;
  }

  const libraryPath = option.libraryDirectoryPath
    ?? option.libraryFilePath
    ?? option.libraryDocumentPath;
  const showPath = source
    ? Boolean(libraryPath)
    : groupLabel(option, engine) === "Library";
  return (
    <div className="min-w-0 flex-1">
      <div className="truncate font-medium text-foreground">{title}</div>
      {engine === "legacy" && option.kind === "plugin" ? (
        <div className="mt-0.5 truncate text-[11px] text-muted-foreground">
          {option.pluginDescription ?? option.pluginCapabilityLabel ?? "Plugin"}
        </div>
      ) : option.kind === "skill" ? (
        <div className="mt-0.5 flex min-w-0 items-center gap-1.5 text-[11px] text-muted-foreground">
          {option.skillCategoryLabel ? (
            <span className="inline-flex shrink-0 items-center rounded-[var(--radius-sm)] border border-border/70 bg-muted/50 px-1.5 py-0.5 leading-none">
              {option.skillCategoryLabel}
            </span>
          ) : null}
          <span className="min-w-0 truncate">{skillDescription}</span>
        </div>
      ) : null}
      {showPath ? (
        <div className="mt-0.5 truncate text-[11px] text-muted-foreground">
          {libraryPath ?? "Doc"}
        </div>
      ) : null}
    </div>
  );
}

type OptionListProps = Omit<MarkdownMentionMenuProps, "style" | "id"> & (
  | { engine: "codemirror"; id: string }
  | { engine: "legacy" | "milkdown"; id?: never }
);

export function MarkdownMentionOptions({
  engine,
  activeIndex,
  id,
  onActiveIndexChange,
  onSelect,
  options,
  placement,
}: OptionListProps) {
  const groups = useMemo(() => {
    const grouped: Array<{ label: string; options: MentionOption[] }> = [];
    for (const option of options) {
      const label = groupLabel(option, engine);
      const existing = grouped.find((group) => group.label === label);
      if (existing) existing.options.push(option);
      else grouped.push({ label, options: [option] });
    }
    return grouped;
  }, [options, engine]);
  const containerMenu = placement === "container";
  const source = engine === "codemirror";
  const legacy = engine === "legacy";
  const menuItem = !source && containerMenu;
  let optionIndex = 0;
  return (
    <>
      {groups.map((group) => (
        <div key={group.label} className="py-0.5">
          {containerMenu ? (
            <div className="px-3 py-1.5 text-xs font-medium text-muted-foreground">
              {group.label}
            </div>
          ) : null}
          {group.options.map((option) => {
            const index = optionIndex;
            optionIndex += 1;
            const libraryOption = source
              ? group.label === "Library"
              : (option.kind === "library_doc" && option.libraryDocumentId)
                || (option.kind === "library_file" && option.libraryFilePath)
                || (option.kind === "library_directory" && option.libraryDirectoryPath);
            const selected = index === activeIndex;
            const optionId = source
              ? `${id}-option-${index}`
              : legacy ? `markdown-mention-option-${option.id}` : undefined;
            return (
              <button
                id={optionId}
                key={option.id}
                type="button"
                role={menuItem ? "menuitem" : "option"}
                aria-selected={menuItem ? undefined : selected}
                aria-label={source && option.kind === "skill"
                  ? `${option.skillDisplayName ?? option.name}, ${option.skillCategoryLabel ?? "Skill"}`
                  : undefined}
                data-testid={`markdown-mention-option-${option.id}`}
                data-mention-option-index={index}
                data-chat-composer-menu-item={containerMenu ? true : undefined}
                className={legacy ? cn(
                  containerMenu
                    ? "chat-composer-menu-row"
                    : "flex w-full items-center gap-2 px-3 py-1.5 text-left text-sm transition-colors hover:bg-accent/50",
                  selected && (containerMenu ? "bg-[color:var(--surface-active)] text-foreground" : "bg-accent"),
                ) : cn(
                  containerMenu
                    ? "chat-composer-menu-row"
                    : "flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm",
                  selected
                    ? containerMenu
                      ? "bg-[color:var(--surface-active)] text-foreground"
                      : "bg-accent text-accent-foreground"
                    : "hover:bg-accent/60",
                )}
                onMouseDown={(event) => {
                  event.preventDefault(); // prevent blur
                  onSelect(option);
                }}
                onMouseEnter={() => onActiveIndexChange(index)}
              >
                <OptionIcon engine={engine} option={option} />
                <OptionContent engine={engine} option={option} containerMenu={containerMenu} />
                {option.kind === "chat" && option.chatConversationId ? (
                  <span
                    className={legacy
                      ? "ml-auto shrink-0 text-[11px] text-muted-foreground"
                      : "ml-auto text-[11px] text-muted-foreground"}
                    title={legacy && option.chatUpdatedAt ? formatDateTime(option.chatUpdatedAt) : undefined}
                  >
                    {legacy && option.chatUpdatedAt ? relativeTime(option.chatUpdatedAt) ?? "Chat" : "Chat"}
                  </span>
                ) : null}
                {libraryOption ? (
                  <span className="ml-auto text-[11px] text-muted-foreground">
                    {option.kind === "library_directory" ? "Folder" : "Doc"}
                  </span>
                ) : null}
                {option.kind === "skill" && !containerMenu ? (
                  <span className="ml-auto text-[11px] text-muted-foreground">
                    Skill
                  </span>
                ) : null}
                {legacy && option.kind === "plugin" && option.pluginCapabilityLabel ? (
                  <span className="ml-auto shrink-0 text-[11px] text-muted-foreground">
                    {option.pluginCapabilityLabel}
                  </span>
                ) : null}
              </button>
            );
          })}
        </div>
      ))}
    </>
  );
}

export function MarkdownMentionMenu({
  activeIndex,
  id,
  onActiveIndexChange,
  onSelect,
  options,
  placement,
  style,
}: MarkdownMentionMenuProps) {
  const scrollbarRef = useScrollbarActivityRef();
  const containerMenu = placement === "container";
  const activeOptionId = options[activeIndex]?.id;
  useEffect(() => {
    document.getElementById(`${id}-option-${activeIndex}`)
      ?.scrollIntoView?.({ block: "nearest" });
  }, [activeIndex, activeOptionId, id]);

  const menu = (
    <div
      id={id}
      ref={scrollbarRef}
      role="listbox"
      aria-label="Reference suggestions"
      data-testid="markdown-mention-menu"
      className={cn(
        "pointer-events-auto scrollbar-auto-hide fixed z-[70] overflow-y-auto rounded-lg border border-border p-1.5 shadow-lg",
        containerMenu
          ? "chat-composer-context-menu motion-chat-composer-menu-pop surface-overlay text-foreground"
          : "bg-popover text-popover-foreground",
      )}
      style={style}
    >
      <MarkdownMentionOptions
        engine="codemirror"
        id={id}
        options={options}
        activeIndex={activeIndex}
        placement={placement}
        onActiveIndexChange={onActiveIndexChange}
        onSelect={onSelect}
      />
    </div>
  );

  return typeof document === "undefined" ? menu : createPortal(menu, document.body);
}
