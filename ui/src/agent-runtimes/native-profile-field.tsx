import { ChoosePathButton } from "../components/PathInstructionsModal";
import { DraftInput, Field, help, inputClass, ToggleField } from "../components/agent-config-primitives";
import type { AgentRuntimeConfigFieldsProps } from "./types";

export function NativeProfileField({
  isCreate, values, set, config, eff, mark, disabled, agentRuntimeType,
}: AgentRuntimeConfigFieldsProps) {
  const profile = isCreate
    ? values?.nativeProfileId ?? "operator-default"
    : eff("agentRuntimeConfig", "profileId", String(config.profileId ?? (agentRuntimeType === "opencode_local" ? "operator-default" : "default")));
  return (
    <Field label="Native Chat Profile" hint={agentRuntimeType === "opencode_local"
      ? "Operator Profile uses your local login, settings, and plugins. Agent Profile requires a configured managed profile."
      : "Use your existing local login and settings. Agent Profile uses the existing Rudder-managed profile."}>
      <select
        aria-label="Native Chat Profile"
        className="w-full rounded-md border border-border px-2.5 py-1.5 bg-transparent outline-none text-sm"
        value={profile}
        disabled={disabled}
        onChange={(event) => isCreate
          ? set?.({ nativeProfileId: event.target.value })
          : mark("agentRuntimeConfig", "profileId", event.target.value)}
      >
        <option value="operator-default">Operator native Profile</option>
        <option value="default">Agent Profile</option>
        {profile !== "operator-default" && profile !== "default" ? (
          <option value={profile}>{profile}</option>
        ) : null}
      </select>
    </Field>
  );
}

const instructionsFileHint =
  "Absolute path to a markdown file (e.g. SOUL.md) that defines this agent's role and persona. Rudder injects its shared operating contract separately.";

export function renderInstructionsFile(
  { isCreate, values, set, config, eff, mark, hideInstructionsFile }: AgentRuntimeConfigFieldsProps,
  note = "",
) {
  if (hideInstructionsFile) return null;
  return (
    <Field label="Agent instructions file" hint={instructionsFileHint + note}>
      <div className="flex items-center gap-2">
        <DraftInput
          value={isCreate
            ? values!.instructionsFilePath ?? ""
            : eff("agentRuntimeConfig", "instructionsFilePath", String(config.instructionsFilePath ?? ""))}
          onCommit={(value) => isCreate
            ? set!({ instructionsFilePath: value })
            : mark("agentRuntimeConfig", "instructionsFilePath", value || undefined)}
          immediate
          className={inputClass}
          placeholder="/absolute/path/to/SOUL.md"
        />
        <ChoosePathButton
          selectionType="file"
          onPathSelected={(path) => isCreate
            ? set!({ instructionsFilePath: path })
            : mark("agentRuntimeConfig", "instructionsFilePath", path)}
        />
      </div>
    </Field>
  );
}

export function renderLocalConfigFields(props: AgentRuntimeConfigFieldsProps) {
  return (
    <>
      <NativeProfileField {...props} />
      {renderInstructionsFile(props)}
    </>
  );
}

export function renderLocalToggle(
  { isCreate, values, set, config, eff, mark }: AgentRuntimeConfigFieldsProps,
  field: "chrome" | "dangerouslySkipPermissions" | "search",
  label: string,
) {
  return (
    <ToggleField
      label={label}
      hint={help[field]}
      checked={isCreate
        ? values![field]
        : eff("agentRuntimeConfig", field, field === "search" ? Boolean(config[field]) : config[field] === true)}
      onChange={(value) => isCreate ? set!({ [field]: value }) : mark("agentRuntimeConfig", field, value)}
    />
  );
}
