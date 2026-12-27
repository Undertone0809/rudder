import { ToggleSwitch } from "@/components/ui/toggle-switch";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { ChevronDown, ChevronRight, HelpCircle } from "lucide-react";
import { useEffect, useState } from "react";
import { cn } from "../lib/utils";

/* ---- Help text for (?) tooltips ---- */
export const help: Record<string, string> = {
  name: "Display name for this agent.",
  title: "Job title shown on the agent profile.",
  role: "Organizational role. Determines position and capabilities.",
  capabilities: "Describes what this agent can do and is used for task routing.",
  agentRuntimeType: "How this agent runs: local CLI (Claude/Codex/OpenCode), OpenClaw Gateway, spawned process, or generic HTTP webhook.",
  cwd: "Deprecated legacy working directory fallback for local runtimes. Existing agents may still carry this value, but new configurations should use project workspaces instead.",
  promptTemplate: "For new local agents, Rudder can materialize this as SOUL.md. For existing runtime configs, it is sent on every heartbeat; keep it small and use it for dynamic task framing, not large static instructions.",
  model: "Override the default model used by the runtime.",
  modelFallbacks: "Fallback runtime/model attempts tried in order when the primary invocation fails. Each fallback can use its own provider and advanced config.",
  thinkingEffort: "Control model reasoning depth. Supported values vary by runtime/model.",
  cursorMode: "Cursor CLI execution mode passed through --mode. Plan is read-only planning; Ask is read-only Q&A. Leave on the runtime default for normal autonomous runs.",
  chrome: "Enable Claude's Chrome integration by passing --chrome.",
  dangerouslySkipPermissions: "Run Claude with the dangerous permission bypass. Leave off unless a trusted local agent explicitly needs unrestricted tool execution.",
  dangerouslyBypassSandbox: "Request unrestricted Codex execution. With Operator Profile, the native Profile must already permit bypass. Leave off to inherit its approval and sandbox settings.",
  search: "Enable Codex web search capability during runs.",
  countSubscriptionUsageAsCost: "Normally on for Codex subscription login runs. Known models are estimated as API-equivalent spend and count toward Rudder spend and budget hard stops. Turn this off only when this agent's subscription usage should remain $0.",
  workspaceStrategy: "How Rudder should realize a run workspace for this agent. Keep project_primary for normal cwd execution, or use git_worktree for issue-scoped isolated checkouts.",
  workspaceBaseRef: "Base git ref used when creating a worktree branch. Leave blank to use the resolved workspace ref or HEAD.",
  workspaceBranchTemplate: "Template for naming derived branches. Supports {{issue.identifier}}, {{issue.title}}, {{agent.name}}, {{project.id}}, {{workspace.repoRef}}, and {{slug}}.",
  worktreeParentDir: "Directory where derived worktrees should be created. Absolute, ~-prefixed, and repo-relative paths are supported.",
  runtimeServicesJson: "Optional workspace runtime service definitions. Use this for shared app servers, workers, or other long-lived companion processes attached to the workspace.",
  maxTurnsPerRun: "Maximum number of agentic turns (tool calls) per agent run.",
  command: "The command to execute (e.g. node, python).",
  localCommand: "Override the path to the CLI command you want the runtime to call (e.g. /usr/local/bin/claude, codex, opencode).",
  args: "Command-line arguments, comma-separated.",
  extraArgs: "Extra CLI arguments for local runtimes, comma-separated.",
  envVars: "Environment variables injected into the runtime process. Use plain values or secret references.",
  bootstrapPrompt: "Only sent when Rudder starts a fresh session. Use this for stable setup guidance that should not be repeated on every heartbeat.",
  payloadTemplateJson: "Optional JSON merged into remote runtime request payloads before Rudder adds its standard wake and workspace fields.",
  webhookUrl: "The URL that receives POST requests when the agent is invoked.",
  heartbeatInterval: "Run this agent automatically on a timer. Useful for periodic tasks like checking for new work.",
  heartbeatPreflight: "Check Rudder for assigned or review work before launching the runtime on timer heartbeats.",
  intervalSec: "Seconds between automatic heartbeat invocations.",
  timeoutSec: "Maximum seconds a run can take before being terminated. 0 means no timeout.",
  graceSec: "Seconds to wait after sending interrupt before force-killing the process.",
  wakeOnDemand: "Allow this agent to be woken by assignments, API calls, UI actions, or automated systems.",
  cooldownSec: "Minimum seconds between consecutive agent runs.",
  maxConcurrentRuns: "Maximum number of agent runs Rudder may execute simultaneously for this agent. This is separate from the timer heartbeat interval.",
  budgetMonthlyCents: "Monthly spending limit in cents. 0 means no limit.",
};

export const adapterLabels: Record<string, string> = {
  claude_local: "Claude Code (local)",
  codex_local: "Codex (local)",
  gemini_local: "Gemini CLI (removed)",
  opencode_local: "OpenCode (local)",
  pi_local: "Pi (local)",
  openclaw_gateway: "OpenClaw Gateway",
  hermes_gateway: "Hermes (HTTP gateway)",
  hermes_local: "Hermes",
  cursor: "Cursor (local)",
  process: "Process",
  http: "HTTP",
};

/* ---- Shared input class ---- */
export const inputClass =
  "w-full rounded-md border border-border px-2.5 py-1.5 bg-transparent outline-none text-sm font-mono placeholder:text-muted-foreground/40";

export function parseCommaArgs(value: string): string[] {
  return value
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
}

export function formatArgList(value: unknown): string {
  if (Array.isArray(value)) {
    return value
      .filter((item): item is string => typeof item === "string")
      .join(", ");
  }
  return typeof value === "string" ? value : "";
}

/* ---- Primitive components ---- */

export function HintIcon({ text }: { text: string }) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <button type="button" className="inline-flex text-muted-foreground/50 hover:text-muted-foreground transition-colors">
          <HelpCircle className="h-3 w-3" />
        </button>
      </TooltipTrigger>
      <TooltipContent side="top" className="max-w-xs">
        {text}
      </TooltipContent>
    </Tooltip>
  );
}

export function Field({
  label,
  hint,
  description,
  children,
}: {
  label: string;
  hint?: string;
  description?: string;
  children: React.ReactNode;
}) {
  return (
    <div>
      <div className="mb-1 flex items-center gap-1.5">
        <label className={description ? "text-sm text-foreground" : "text-xs text-muted-foreground"}>{label}</label>
        {hint && <HintIcon text={hint} />}
      </div>
      {description ? (
        <p className="mb-2 text-sm leading-snug text-muted-foreground">{description}</p>
      ) : null}
      {children}
    </div>
  );
}

interface ToggleFieldProps {
  label: string;
  hint?: string;
  description?: string;
  checked: boolean;
  onChange: (v: boolean) => void;
}

function ToggleRow({
  label,
  hint,
  description,
  checked,
  onChange,
  align,
}: ToggleFieldProps & { align: "start" | "center" }) {
  return (
    <div className={align === "start"
      ? "flex items-start justify-between gap-3"
      : "flex items-center justify-between gap-3"}>
      <div className="min-w-0">
        <div className="flex items-center gap-1.5">
          <span className={description ? "text-sm text-foreground" : "text-xs text-muted-foreground"}>{label}</span>
          {hint && <HintIcon text={hint} />}
        </div>
        {description ? (
          <p className="mt-1 max-w-[42rem] text-sm leading-snug text-muted-foreground">{description}</p>
        ) : null}
      </div>
      <ToggleSwitch
        checked={checked}
        size="sm"
        tone="success"
        className={align === "start" ? "mt-0.5 shrink-0" : "shrink-0"}
        aria-label={label}
        onClick={() => onChange(!checked)}
      />
    </div>
  );
}

export function ToggleField(props: ToggleFieldProps) {
  return <ToggleRow {...props} align="start" />;
}

export function ToggleWithNumber({
  onCheckedChange,
  number,
  onNumberChange,
  numberLabel,
  numberHint,
  numberPrefix,
  showNumber,
  ...toggle
}: Omit<ToggleFieldProps, "onChange"> & {
  onCheckedChange: (v: boolean) => void;
  number: number;
  onNumberChange: (v: number) => void;
  numberLabel: string;
  numberHint?: string;
  numberPrefix?: string;
  showNumber: boolean;
}) {
  return (
    <div className="space-y-2">
      <ToggleRow {...toggle} onChange={onCheckedChange} align="center" />
      {showNumber && (
        <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
          {numberPrefix && <span>{numberPrefix}</span>}
          <input
            type="number"
            className="w-16 rounded-md border border-border px-2 py-0.5 bg-transparent outline-none text-xs font-mono text-center"
            value={number}
            onChange={(e) => onNumberChange(Number(e.target.value))}
          />
          <span>{numberLabel}</span>
          {numberHint && <HintIcon text={numberHint} />}
        </div>
      )}
    </div>
  );
}

export function CollapsibleSection({
  title,
  icon,
  open,
  onToggle,
  bordered,
  disabled = false,
  children,
}: {
  title: string;
  icon?: React.ReactNode;
  open: boolean;
  onToggle: () => void;
  bordered?: boolean;
  disabled?: boolean;
  children: React.ReactNode;
}) {
  return (
    <div className={cn(bordered && "border-t border-border")}>
      <button
        type="button"
        aria-expanded={open}
        className="flex items-center gap-2 w-full px-4 py-2 text-xs font-medium text-muted-foreground hover:bg-accent/30 transition-colors"
        disabled={disabled}
        onClick={onToggle}
      >
        {open ? <ChevronDown className="h-3 w-3 transition-transform" /> : <ChevronRight className="h-3 w-3 transition-transform" />}
        {icon}
        {title}
      </button>
      <div
        aria-hidden={!open}
        inert={!open ? true : undefined}
        className={cn(
          "overflow-hidden transition-[max-height,opacity] duration-200 ease-out",
          open ? "max-h-[2000px] opacity-100 visible" : "max-h-0 opacity-0 invisible",
        )}
      >
        <div className="px-4 pb-3">{children}</div>
      </div>
    </div>
  );
}

/**
 * Text input that manages internal draft state.
 * Calls `onCommit` on blur (and optionally on every change if `immediate` is set).
 */
export function DraftInput({
  value,
  onCommit,
  immediate,
  className,
  ...props
}: {
  value: string;
  onCommit: (v: string) => void;
  immediate?: boolean;
  className?: string;
} & Omit<React.InputHTMLAttributes<HTMLInputElement>, "value" | "onChange" | "className">) {
  const [draft, setDraft] = useState(value);
  useEffect(() => setDraft(value), [value]);

  return (
    <input
      className={className}
      value={draft}
      onChange={(e) => {
        setDraft(e.target.value);
        if (immediate) onCommit(e.target.value);
      }}
      onBlur={() => {
        if (draft !== value) onCommit(draft);
      }}
      {...props}
    />
  );
}

/**
 * Number input with draft state and blur-commit.
 */
export function DraftNumberInput({
  value,
  onCommit,
  immediate,
  className,
  ...props
}: {
  value: number;
  onCommit: (v: number) => void;
  immediate?: boolean;
  className?: string;
} & Omit<React.InputHTMLAttributes<HTMLInputElement>, "value" | "onChange" | "className" | "type">) {
  const [draft, setDraft] = useState(String(value));
  useEffect(() => setDraft(String(value)), [value]);

  return (
    <input
      type="number"
      className={className}
      value={draft}
      onChange={(e) => {
        setDraft(e.target.value);
        if (immediate) onCommit(Number(e.target.value) || 0);
      }}
      onBlur={() => {
        const num = Number(draft) || 0;
        if (num !== value) onCommit(num);
      }}
      {...props}
    />
  );
}
