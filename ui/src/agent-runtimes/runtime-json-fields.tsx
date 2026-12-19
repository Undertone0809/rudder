import { useEffect, useState } from "react";
import { DraftInput, Field, help, inputClass } from "../components/agent-config-primitives";
import type { AgentRuntimeConfigFieldsProps } from "./types";

// TODO(issue-worktree-support): re-enable this UI once the workflow is ready to ship.
const SHOW_EXPERIMENTAL_ISSUE_WORKTREE_UI = false;

export function renderGatewayTextField(
  { config, eff, mark }: AgentRuntimeConfigFieldsProps,
  field: "model" | "role" | "rudderApiUrl" | "sessionKey",
  label: string,
  placeholder: string,
  fallback = "",
) {
  return (
    <Field label={label}>
      <DraftInput
        value={eff("agentRuntimeConfig", field, String(config[field] ?? fallback))}
        onCommit={(value) => mark("agentRuntimeConfig", field, value || undefined)}
        immediate
        className={inputClass}
        placeholder={placeholder}
      />
    </Field>
  );
}

function isJsonObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

type JsonFieldProps = Pick<
  AgentRuntimeConfigFieldsProps,
  "isCreate" | "values" | "set" | "config" | "mark"
>;

function JsonField({
  isCreate,
  values,
  set,
  config,
  mark,
  field,
}: JsonFieldProps & { field: "runtimeServicesJson" | "payloadTemplateJson" }) {
  const services = field === "runtimeServicesJson";
  const configKey = services ? "workspaceRuntime" : "payloadTemplate";
  const current = config[configKey];
  const existing = isJsonObject(current) && Object.keys(current).length > 0
    ? JSON.stringify(current, null, 2)
    : "";
  const [draft, setDraft] = useState(existing);

  useEffect(() => {
    if (!isCreate) setDraft(existing);
  }, [existing, isCreate]);

  function updateDraft(next: string) {
    if (isCreate) {
      set?.({ [field]: next });
      return;
    }

    setDraft(next);
    const trimmed = next.trim();
    if (!trimmed) {
      mark("agentRuntimeConfig", configKey, undefined);
      return;
    }

    try {
      const parsed = JSON.parse(trimmed);
      if (isJsonObject(parsed)) mark("agentRuntimeConfig", configKey, parsed);
    } catch {
      // Keep local draft until JSON is valid.
    }
  }

  return (
    <Field label={services ? "Runtime services JSON" : "Payload template JSON"} hint={help[field]}>
      <textarea
        className={inputClass + (services ? " min-h-[148px]" : " min-h-[132px]")}
        value={isCreate ? values?.[field] ?? "" : draft}
        onChange={(e) => updateDraft(e.target.value)}
        placeholder={services
          ? `{\n  "services": [\n    {\n      "name": "preview",\n      "lifecycle": "ephemeral",\n      "metadata": {\n        "purpose": "remote preview"\n      }\n    }\n  ]\n}`
          : `{\n  "agentId": "remote-agent-123",\n  "metadata": {\n    "team": "platform"\n  }\n}`}
      />
    </Field>
  );
}

export function RuntimeServicesJsonField(props: JsonFieldProps) {
  if (!SHOW_EXPERIMENTAL_ISSUE_WORKTREE_UI) return null;
  return <JsonField {...props} field="runtimeServicesJson" />;
}

export function PayloadTemplateJsonField(props: JsonFieldProps) {
  return <JsonField {...props} field="payloadTemplateJson" />;
}
