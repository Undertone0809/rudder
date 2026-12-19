import {
  DraftNumberInput,
  Field,
  help,
  inputClass,
} from "../../components/agent-config-primitives";
import { LocalWorkspaceRuntimeFields } from "../local-workspace-runtime-fields";
import { NativeProfileField, renderInstructionsFile, renderLocalToggle } from "../native-profile-field";
import type { AgentRuntimeConfigFieldsProps } from "../types";

export function ClaudeLocalConfigFields(props: AgentRuntimeConfigFieldsProps) {
  const { hideInstructionsFile, disabled, ...workspace } = props;
  return (
    <>
      <NativeProfileField {...workspace} disabled={disabled} />
      {renderInstructionsFile(props)}
      <LocalWorkspaceRuntimeFields {...workspace} />
    </>
  );
}

export function ClaudeLocalAdvancedFields(props: AgentRuntimeConfigFieldsProps) {
  const { isCreate, values, set, config, eff, mark } = props;
  return (
    <>
      {renderLocalToggle(props, "chrome", "Enable Chrome")}
      {renderLocalToggle(props, "dangerouslySkipPermissions", "Skip permissions")}
      <Field label="Max turns per run" hint={help.maxTurnsPerRun}>
        {isCreate ? (
          <input
            type="number"
            className={inputClass}
            value={values!.maxTurnsPerRun}
            onChange={(e) => set!({ maxTurnsPerRun: Number(e.target.value) })}
          />
        ) : (
          <DraftNumberInput
            value={eff(
              "agentRuntimeConfig",
              "maxTurnsPerRun",
              Number(config.maxTurnsPerRun ?? 300),
            )}
            onCommit={(v) => mark("agentRuntimeConfig", "maxTurnsPerRun", v || 300)}
            immediate
            className={inputClass}
          />
        )}
      </Field>
    </>
  );
}
