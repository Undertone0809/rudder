import { DraftInput, Field, inputClass } from "../../components/agent-config-primitives";
import { renderRuntimeUrl } from "../http/config-fields";
import { PayloadTemplateJsonField, renderGatewayTextField } from "../runtime-json-fields";
import type { AgentRuntimeConfigFieldsProps } from "../types";

export function HermesGatewayConfigFields(props: AgentRuntimeConfigFieldsProps) {
  const { isCreate, values, set, config, eff, mark } = props;
  return (
    <>
      {renderRuntimeUrl(props, "Hermes API Server URL", "http://127.0.0.1:8642")}
      <Field label="API Server key">
        <DraftInput
          value={isCreate ? values!.apiKey ?? "" : eff("agentRuntimeConfig", "apiKey", String(config.apiKey ?? ""))}
          onCommit={(value) => isCreate ? set!({ apiKey: value }) : mark("agentRuntimeConfig", "apiKey", value || undefined)}
          immediate type="password" className={inputClass} placeholder="API_SERVER_KEY"
        />
      </Field>
      {!isCreate && (
        <>
          {renderGatewayTextField(props, "model", "Model", "hermes-agent or configured route alias")}
          <Field label="Session strategy">
            <select value={String(eff("agentRuntimeConfig", "sessionKeyStrategy", String(config.sessionKeyStrategy ?? "issue")))} onChange={(event) => mark("agentRuntimeConfig", "sessionKeyStrategy", event.target.value)} className={inputClass}>
              <option value="issue">Per issue</option>
              <option value="fixed">Fixed</option>
              <option value="run">Per run</option>
            </select>
          </Field>
          {renderGatewayTextField(props, "sessionKey", "Session key", "rudder")}
        </>
      )}
      <PayloadTemplateJsonField {...props} />
    </>
  );
}
