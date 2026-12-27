import {
  DraftInput,
  Field,
  help,
  inputClass,
} from "../../components/agent-config-primitives";
import type { AgentRuntimeConfigFieldsProps } from "../types";

export function renderRuntimeUrl(
  { isCreate, values, set, config, eff, mark }: AgentRuntimeConfigFieldsProps,
  label: string,
  placeholder: string,
) {
  return (
    <Field label={label} hint={help.webhookUrl}>
      <DraftInput
        value={
          isCreate
            ? values!.url
            : eff("agentRuntimeConfig", "url", String(config.url ?? ""))
        }
        onCommit={(v) =>
          isCreate
            ? set!({ url: v })
            : mark("agentRuntimeConfig", "url", v || undefined)
        }
        immediate
        className={inputClass}
        placeholder={placeholder}
      />
    </Field>
  );
}

export function HttpConfigFields(props: AgentRuntimeConfigFieldsProps) {
  return renderRuntimeUrl(props, "Webhook URL", "https://...");
}
