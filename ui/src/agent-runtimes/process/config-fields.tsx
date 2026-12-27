import {
  DraftInput,
  Field,
  formatArgList,
  help,
  inputClass,
  parseCommaArgs,
} from "../../components/agent-config-primitives";
import type { AgentRuntimeConfigFieldsProps } from "../types";

export function renderCommandFields(
  { isCreate, values, set, config, eff, mark, disabled }: AgentRuntimeConfigFieldsProps,
  localCommand?: string,
) {
  const local = localCommand !== undefined;
  const args = local ? "extraArgs" : "args";
  return (
    <>
      <Field label="Command" hint={local ? help.localCommand : help.command}>
        <DraftInput
          value={isCreate
            ? values!.command
            : eff("agentRuntimeConfig", "command", String(config.command ?? ""))}
          onCommit={(value) => isCreate
            ? set!({ command: value })
            : mark("agentRuntimeConfig", "command", value || undefined)}
          immediate
          className={inputClass}
          placeholder={localCommand ?? "e.g. node, python"}
          disabled={local ? disabled : undefined}
        />
      </Field>
      <Field label={local ? "Extra args (comma-separated)" : "Args (comma-separated)"} hint={help[args]}>
        <DraftInput
          value={isCreate ? values![args] : eff("agentRuntimeConfig", args, formatArgList(config[args]))}
          onCommit={(value) => isCreate
            ? set!({ [args]: value })
            : mark("agentRuntimeConfig", args, value ? parseCommaArgs(value) : undefined)}
          immediate
          className={inputClass}
          placeholder={local ? "e.g. --verbose, --foo=bar" : "e.g. script.js, --flag"}
          disabled={local ? disabled : undefined}
        />
      </Field>
    </>
  );
}

export function ProcessConfigFields(props: AgentRuntimeConfigFieldsProps) {
  return renderCommandFields(props);
}
