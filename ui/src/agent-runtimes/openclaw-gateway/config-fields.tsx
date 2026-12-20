import { Eye, EyeOff } from "lucide-react";
import { useState } from "react";
import {
  DraftInput,
  Field,
  formatArgList,
  inputClass,
  parseCommaArgs,
} from "../../components/agent-config-primitives";
import { renderRuntimeUrl } from "../http/config-fields";
import {
  PayloadTemplateJsonField,
  renderGatewayTextField,
  RuntimeServicesJsonField,
} from "../runtime-json-fields";
import type { AgentRuntimeConfigFieldsProps } from "../types";

function SecretField({
  label,
  value,
  onCommit,
  placeholder,
}: {
  label: string;
  value: string;
  onCommit: (v: string) => void;
  placeholder?: string;
}) {
  const [visible, setVisible] = useState(false);
  return (
    <Field label={label}>
      <div className="relative">
        <button
          type="button"
          onClick={() => setVisible((v) => !v)}
          className="absolute left-2 top-1/2 -translate-y-1/2 text-muted-foreground/50 hover:text-muted-foreground transition-colors"
        >
          {visible ? <Eye className="h-3.5 w-3.5" /> : <EyeOff className="h-3.5 w-3.5" />}
        </button>
        <DraftInput
          value={value}
          onCommit={onCommit}
          immediate
          type={visible ? "text" : "password"}
          className={inputClass + " pl-8"}
          placeholder={placeholder}
        />
      </div>
    </Field>
  );
}

export function OpenClawGatewayConfigFields(props: AgentRuntimeConfigFieldsProps) {
  const { isCreate, values, set, config, eff, mark } = props;
  const configuredHeaders =
    config.headers && typeof config.headers === "object" && !Array.isArray(config.headers)
      ? (config.headers as Record<string, unknown>)
      : {};
  const effectiveHeaders =
    (eff("agentRuntimeConfig", "headers", configuredHeaders) as Record<string, unknown>) ?? {};

  const effectiveGatewayToken = typeof effectiveHeaders["x-openclaw-token"] === "string"
    ? String(effectiveHeaders["x-openclaw-token"])
    : typeof effectiveHeaders["x-openclaw-auth"] === "string"
      ? String(effectiveHeaders["x-openclaw-auth"])
      : "";

  const commitGatewayToken = (rawValue: string) => {
    const nextValue = rawValue.trim();
    const nextHeaders: Record<string, unknown> = { ...effectiveHeaders };
    if (nextValue) nextHeaders["x-openclaw-token"] = nextValue;
    else delete nextHeaders["x-openclaw-token"];
    delete nextHeaders["x-openclaw-auth"];
    mark("agentRuntimeConfig", "headers", Object.keys(nextHeaders).length > 0 ? nextHeaders : undefined);
  };

  const createGatewayToken = (rawValue: string) => {
    set?.({ authToken: rawValue });
  };

  const sessionStrategy = eff(
    "agentRuntimeConfig",
    "sessionKeyStrategy",
    String(config.sessionKeyStrategy ?? "fixed"),
  );

  return (
    <>
      {renderRuntimeUrl(props, "Gateway URL", "ws://127.0.0.1:18789")}

      {isCreate && (
        <SecretField
          label="Gateway auth token"
          value={values!.authToken ?? ""}
          onCommit={createGatewayToken}
          placeholder="OpenClaw gateway token"
        />
      )}

      <PayloadTemplateJsonField {...props} />
      <RuntimeServicesJsonField {...props} />

      {!isCreate && (
        <>
          {renderGatewayTextField(props, "rudderApiUrl", "Rudder API URL override", "https://rudder.example")}

          <Field label="Session strategy">
            <select
              value={sessionStrategy}
              onChange={(e) => mark("agentRuntimeConfig", "sessionKeyStrategy", e.target.value)}
              className={inputClass}
            >
              <option value="fixed">Fixed</option>
              <option value="issue">Per issue</option>
              <option value="run">Per run</option>
            </select>
          </Field>

          {sessionStrategy === "fixed" &&
            renderGatewayTextField(props, "sessionKey", "Session key", "rudder", "rudder")}

          <SecretField
            label="Gateway auth token (x-openclaw-token)"
            value={effectiveGatewayToken}
            onCommit={commitGatewayToken}
            placeholder="OpenClaw gateway token"
          />

          {renderGatewayTextField(props, "role", "Role", "operator", "operator")}

          <Field label="Scopes (comma-separated)">
            <DraftInput
              value={eff("agentRuntimeConfig", "scopes", formatArgList(config.scopes ?? ["operator.read", "operator.write"]))}
              onCommit={(v) => {
                const parsed = parseCommaArgs(v);
                mark("agentRuntimeConfig", "scopes", parsed.length > 0 ? parsed : undefined);
              }}
              immediate
              className={inputClass}
              placeholder="operator.read, operator.write"
            />
          </Field>

          <Field label="Wait timeout (ms)">
            <DraftInput
              value={eff("agentRuntimeConfig", "waitTimeoutMs", String(config.waitTimeoutMs ?? "120000"))}
              onCommit={(v) => {
                const parsed = Number.parseInt(v.trim(), 10);
                mark(
                  "agentRuntimeConfig",
                  "waitTimeoutMs",
                  Number.isFinite(parsed) && parsed > 0 ? parsed : undefined,
                );
              }}
              immediate
              className={inputClass}
              placeholder="120000"
            />
          </Field>

          <Field label="Device auth">
            <div className="text-xs text-muted-foreground leading-relaxed">
              Always enabled for gateway agents. Rudder persists a device key during onboarding so pairing approvals
              remain stable across runs.
            </div>
          </Field>
        </>
      )}
    </>
  );
}
