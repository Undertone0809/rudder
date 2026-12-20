import { DEFAULT_CODEX_LOCAL_COUNT_SUBSCRIPTION_USAGE_AS_COST } from "@rudderhq/agent-runtime-codex-local";
import {
  Field,
  help,
  inputClass,
  ToggleField,
} from "../../components/agent-config-primitives";
import { LocalWorkspaceRuntimeFields } from "../local-workspace-runtime-fields";
import { renderInstructionsFile, renderLocalToggle } from "../native-profile-field";
import type { AgentRuntimeConfigFieldsProps } from "../types";

export function CodexLocalConfigFields(props: AgentRuntimeConfigFieldsProps) {
  const { isCreate, values, set, config, eff, mark } = props;
  const { hideInstructionsFile, disabled, ...workspace } = props;
  const bypassEnabled =
    config.dangerouslyBypassApprovalsAndSandbox === true || config.dangerouslyBypassSandbox === true;

  return (
    <>
      <Field label="Native Chat Profile" hint="Uses the existing local Codex login and settings in place. Agent Profile keeps this Agent's existing Rudder Codex home.">
        <select className={inputClass}
          value={isCreate ? values!.codexProfileId ?? "operator-default" : eff("agentRuntimeConfig", "profileId", String(config.profileId ?? "default"))}
          onChange={(event) => isCreate ? set!({
            codexProfileId: event.target.value,
            ...(!values!.codexBypassCustomized ? { dangerouslyBypassSandbox: event.target.value === "default" } : {}),
          }) : mark("agentRuntimeConfig", "profileId", event.target.value)}>
          <option value="operator-default">Operator native Profile</option>
          <option value="default">Agent Profile</option>
        </select>
      </Field>
      {renderInstructionsFile(props, " Note: Codex may still auto-apply repo-scoped AGENTS.md files from the workspace.")}
      <ToggleField
        label="Bypass sandbox"
        hint={help.dangerouslyBypassSandbox}
        checked={
          isCreate
            ? values!.dangerouslyBypassSandbox
            : eff(
                "agentRuntimeConfig",
                "dangerouslyBypassApprovalsAndSandbox",
                bypassEnabled,
              )
        }
        onChange={(v) =>
          isCreate
            ? set!({ dangerouslyBypassSandbox: v, codexBypassCustomized: true })
            : mark("agentRuntimeConfig", "dangerouslyBypassApprovalsAndSandbox", v)
        }
      />
      {renderLocalToggle(props, "search", "Enable search")}
      <ToggleField
        label="Estimate subscription usage cost"
        hint={help.countSubscriptionUsageAsCost}
        checked={
          isCreate
            ? Boolean(values!.countSubscriptionUsageAsCost)
            : eff(
                "agentRuntimeConfig",
                "countSubscriptionUsageAsCost",
                typeof config.countSubscriptionUsageAsCost === "boolean"
                  ? Boolean(config.countSubscriptionUsageAsCost)
                  : DEFAULT_CODEX_LOCAL_COUNT_SUBSCRIPTION_USAGE_AS_COST,
              )
        }
        onChange={(v) =>
          isCreate
            ? set!({ countSubscriptionUsageAsCost: v })
            : mark("agentRuntimeConfig", "countSubscriptionUsageAsCost", v)
        }
      />
      <LocalWorkspaceRuntimeFields {...workspace} />
    </>
  );
}
