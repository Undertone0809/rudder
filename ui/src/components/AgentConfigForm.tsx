import { Button } from "@/components/ui/button";
import type { CreateConfigValues, ModelFallbackConfig } from "@rudderhq/agent-runtime-utils";
import type {
  Agent
} from "@rudderhq/shared";
import {
  AGENT_RUN_CONCURRENCY_DEFAULT,
  AGENT_RUN_CONCURRENCY_MAX,
  AGENT_RUN_CONCURRENCY_MIN
} from "@rudderhq/shared";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Heart } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { getUIAdapter } from "../agent-runtimes";
import { agentsApi } from "../api/agents";
import { assetsApi } from "../api/assets";
import { secretsApi } from "../api/secrets";
import { useOrganization } from "../context/OrganizationContext";
import { queryKeys } from "../lib/queryKeys";
import { cn } from "../lib/utils";
import {
  CollapsibleSection,
  DraftInput,
  DraftNumberInput,
  Field,
  help,
  ToggleField,
  ToggleWithNumber
} from "./agent-config-primitives";
import {
  type AgentConfigFormProps,
  type applyRuntimeChainOrder,
  createValuesForRuntime,
  defaultConfigForRuntime,
  defaultFallbackItemForChain,
  emptyOverlay,
  hasClearedConfigValue,
  inputClass,
  isOverlayDirty,
  LOCAL_MODEL_RUNTIME_TYPES,
  normalizeModelFallbacksForEditor,
  omitClearedConfigValues,
  type Overlay,
  primaryModelFallbackKey,
  runtimeChainItemsFromConfig,
  type RuntimeEnvironmentTestItemResult,
  thinkingEffortKeyForRuntime,
} from "./AgentConfigForm.helpers";
import {
  renderEnvironmentResults,
  RuntimeChain,
  runtimeEnvironmentTargets,
  testRuntimeTargets,
  useRuntimeChainSensors,
} from "./AgentConfigForm.runtime-chain";
import { MarkdownEditor } from "./MarkdownEditor";

/* ---- Create mode values ---- */

// Canonical type lives in @rudderhq/agent-runtime-utils; re-exported here
// so existing imports from this file keep working.
export type { CreateConfigValues } from "@rudderhq/agent-runtime-utils";

export {
  filterRuntimeEnvironmentDisplayChecks,
  normalizeModelFallbacksForEditor,
  normalizeRuntimeEnvironmentDisplayStatus
} from "./AgentConfigForm.helpers";

/* ---- Props ---- */

export function AgentConfigForm(props: AgentConfigFormProps) {
  const { mode, adapterModels: externalModels } = props;
  const isCreate = mode === "create";
  const cards = props.sectionLayout === "cards";
  const showAdapterTypeField = props.showAdapterTypeField ?? true;
  const showAdapterTestEnvironmentButton = props.showAdapterTestEnvironmentButton ?? true;
  const showCreateRunPolicySection = props.showCreateRunPolicySection ?? true;
  const hideInstructionsFile = props.hideInstructionsFile ?? false;
  const { selectedOrganizationId } = useOrganization();
  const queryClient = useQueryClient();

  const { data: availableSecrets = [] } = useQuery({
    queryKey: selectedOrganizationId ? queryKeys.secrets.list(selectedOrganizationId) : ["secrets", "none"],
    queryFn: () => secretsApi.list(selectedOrganizationId!),
    enabled: Boolean(selectedOrganizationId),
  });

  const createSecret = useMutation({
    mutationFn: (input: { name: string; value: string }) => {
      if (!selectedOrganizationId) throw new Error("Select a organization to create secrets");
      return secretsApi.create(selectedOrganizationId, input);
    },
    onSuccess: () => {
      if (!selectedOrganizationId) return;
      queryClient.invalidateQueries({ queryKey: queryKeys.secrets.list(selectedOrganizationId) });
    },
  });

  const uploadMarkdownImage = useMutation({
    mutationFn: async ({ file, namespace }: { file: File; namespace: string }) => {
      if (!selectedOrganizationId) throw new Error("Select a organization to upload images");
      return assetsApi.uploadImage(selectedOrganizationId, file, namespace);
    },
  });

  // ---- Edit mode: overlay for dirty tracking ----
  const [overlay, setOverlay] = useState<Overlay>(emptyOverlay);
  const agentRef = useRef<Agent | null>(null);

  // Clear overlay when agent data refreshes (after save)
  useEffect(() => {
    if (!isCreate) {
      if (agentRef.current !== null && props.agent !== agentRef.current) {
        setOverlay({ ...emptyOverlay });
      }
      agentRef.current = props.agent;
    }
  }, [isCreate, !isCreate ? props.agent : undefined]); // eslint-disable-line react-hooks/exhaustive-deps

  const isDirty = !isCreate && isOverlayDirty(overlay);

  /** Read effective value: overlay if dirty, else original */
  function eff<T>(group: keyof Omit<Overlay, "agentRuntimeType">, field: string, original: T): T {
    const o = overlay[group];
    if (field in o) return o[field] as T;
    return original;
  }

  /** Mark field dirty in overlay */
  function mark(group: keyof Omit<Overlay, "agentRuntimeType">, field: string, value: unknown) {
    setOverlay((prev) => ({
      ...prev,
      [group]: { ...prev[group], [field]: value },
    }));
  }

  function markAgentRuntimeConfigPatch(patch: Record<string, unknown>) {
    setOverlay((prev) => ({
      ...prev,
      agentRuntimeConfig: { ...prev.agentRuntimeConfig, ...patch },
    }));
  }

  /** Build accumulated patch and send to parent */
  const handleCancel = useCallback(() => {
    setOverlay({ ...emptyOverlay });
  }, []);

  const handleSave = useCallback(() => {
    if (isCreate || !isDirty) return;
    const agent = props.agent;
    const patch: Record<string, unknown> = {};

    if (Object.keys(overlay.identity).length > 0) {
      Object.assign(patch, overlay.identity);
    }
    if (overlay.agentRuntimeType !== undefined) {
      patch.agentRuntimeType = overlay.agentRuntimeType;
      // When adapter type changes, send only the new config — don't merge
      // with old config since old adapter fields are meaningless for the new type
      patch.agentRuntimeConfig = omitClearedConfigValues(overlay.agentRuntimeConfig);
    } else if (Object.keys(overlay.agentRuntimeConfig).length > 0) {
      const existing = (agent.agentRuntimeConfig ?? {}) as Record<string, unknown>;
      const nextAgentRuntimeConfig = { ...existing, ...overlay.agentRuntimeConfig };
      patch.agentRuntimeConfig = omitClearedConfigValues(nextAgentRuntimeConfig);
      if (hasClearedConfigValue(overlay.agentRuntimeConfig)) {
        patch.replaceAgentRuntimeConfig = true;
      }
    }
    if (Object.keys(overlay.heartbeat).length > 0) {
      const existingRc = (agent.runtimeConfig ?? {}) as Record<string, unknown>;
      const existingHb = (existingRc.heartbeat ?? {}) as Record<string, unknown>;
      patch.runtimeConfig = { ...existingRc, heartbeat: { ...existingHb, ...overlay.heartbeat } };
    }
    if (Object.keys(overlay.runtime).length > 0) {
      Object.assign(patch, overlay.runtime);
    }

    props.onSave(patch);
  }, [isCreate, isDirty, overlay, props]);

  useEffect(() => {
    if (!isCreate) {
      props.onDirtyChange?.(isDirty);
      props.onSaveActionChange?.(handleSave);
      props.onCancelActionChange?.(handleCancel);
    }
  }, [isCreate, isDirty, props.onDirtyChange, props.onSaveActionChange, props.onCancelActionChange, handleSave, handleCancel]);

  useEffect(() => {
    if (isCreate) return;
    return () => {
      props.onSaveActionChange?.(null);
      props.onCancelActionChange?.(null);
      props.onDirtyChange?.(false);
    };
  }, [isCreate, props.onDirtyChange, props.onSaveActionChange, props.onCancelActionChange]);

  // ---- Resolve values ----
  const config = !isCreate && overlay.agentRuntimeType === undefined
    ? ((props.agent.agentRuntimeConfig ?? {}) as Record<string, unknown>)
    : {};
  const runtimeConfig = !isCreate ? ((props.agent.runtimeConfig ?? {}) as Record<string, unknown>) : {};
  const heartbeat = !isCreate ? ((runtimeConfig.heartbeat ?? {}) as Record<string, unknown>) : {};

  const agentRuntimeType = isCreate
    ? props.values.agentRuntimeType
    : overlay.agentRuntimeType ?? props.agent.agentRuntimeType;
  const isLocal = LOCAL_MODEL_RUNTIME_TYPES.includes(agentRuntimeType as (typeof LOCAL_MODEL_RUNTIME_TYPES)[number]);
  const uiAdapter = useMemo(() => getUIAdapter(agentRuntimeType), [agentRuntimeType]);

  // Keep the model data subscription here for refreshes. Each card resolves its own options.
  const {
    data: _fetchedModels,
    error: fetchedModelsError,
  } = useQuery({
    queryKey: selectedOrganizationId
      ? queryKeys.agents.adapterModels(selectedOrganizationId, agentRuntimeType)
      : ["agents", "none", "adapter-models", agentRuntimeType],
    queryFn: () => agentsApi.adapterModels(selectedOrganizationId!, agentRuntimeType),
    enabled: Boolean(selectedOrganizationId),
  });
  const { data: adapterAvailability = [] } = useQuery({
    queryKey: selectedOrganizationId
      ? queryKeys.agents.adapterAvailability(selectedOrganizationId)
      : ["agents", "none", "adapter-availability"],
    queryFn: () => agentsApi.adapterAvailability(selectedOrganizationId!),
    enabled: Boolean(selectedOrganizationId),
  });

  const [runPolicyAdvancedOpen, setRunPolicyAdvancedOpen] = useState(false);

  // Create mode helpers
  const val = isCreate ? props.values : null;
  const set = isCreate
    ? (patch: Partial<CreateConfigValues>) => props.onChange(patch)
    : null;

  function buildAdapterConfigForTest(): Record<string, unknown> {
    if (isCreate) {
      return uiAdapter.buildAdapterConfig(val!);
    }
    const base = config as Record<string, unknown>;
    return overlay.agentRuntimeType !== undefined
      ? { ...overlay.agentRuntimeConfig }
      : { ...base, ...overlay.agentRuntimeConfig };
  }

  // Current model for display
  const currentModelId = isCreate
    ? val!.model
    : eff("agentRuntimeConfig", "model", String(config.model ?? ""));
  const currentFallbackModels = normalizeModelFallbacksForEditor(
    isCreate
      ? val!.modelFallbacks
      : eff("agentRuntimeConfig", "modelFallbacks", config.modelFallbacks ?? []),
    primaryModelFallbackKey(agentRuntimeType, currentModelId),
  );
  const currentPrimaryRuntimeConfig = isCreate
    ? { ...uiAdapter.buildAdapterConfig(val!), modelFallbacks: val!.modelFallbacks }
    : { ...config, ...overlay.agentRuntimeConfig };
  const runtimeChainItems = useMemo(() => runtimeChainItemsFromConfig({
    primaryRuntimeType: agentRuntimeType,
    primaryModel: currentModelId,
    primaryConfig: currentPrimaryRuntimeConfig,
  }), [agentRuntimeType, currentModelId, currentPrimaryRuntimeConfig]);
  const runtimeChainSensors = useRuntimeChainSensors();

  function applyRuntimeChainReorder(nextRuntimeChain: ReturnType<typeof applyRuntimeChainOrder>) {
    const primaryPatch = {
      ...nextRuntimeChain.primary.config,
      model: nextRuntimeChain.primary.model,
      modelFallbacks: nextRuntimeChain.fallbacks,
    };
    if (isCreate) {
      set!({
        ...(primaryPatch as Partial<CreateConfigValues>),
        agentRuntimeType: nextRuntimeChain.primary.agentRuntimeType,
        model: nextRuntimeChain.primary.model,
        modelFallbacks: nextRuntimeChain.fallbacks,
      });
      return;
    }
    setOverlay((prev) => ({
      ...prev,
      agentRuntimeType: nextRuntimeChain.primary.agentRuntimeType === props.agent.agentRuntimeType
        ? undefined
        : nextRuntimeChain.primary.agentRuntimeType,
      agentRuntimeConfig: {
        ...primaryPatch,
      },
    }));
  }

  const testRuntimeChain = useMutation({
    mutationFn: async (): Promise<RuntimeEnvironmentTestItemResult[]> => {
      if (!selectedOrganizationId) {
        throw new Error("Select a organization to test runtime environment");
      }
      const primaryConfig = { ...buildAdapterConfigForTest() };
      if (agentRuntimeType !== "codex_local" && agentRuntimeType !== "hermes_local") {
        delete primaryConfig.modelFallbacks;
      }
      return testRuntimeTargets(selectedOrganizationId, runtimeEnvironmentTargets(
        agentRuntimeType,
        currentModelId,
        { ...primaryConfig, ...(currentModelId ? { model: currentModelId } : {}) },
        currentFallbackModels,
      ));
    },
  });

  const runtimeEnvironmentResultsByKey = useMemo(() => {
    return new Map((testRuntimeChain.data ?? []).map((item) => [item.key, item]));
  }, [testRuntimeChain.data]);

  function clearEffort(runtimeType: string) {
    return runtimeType === "codex_local"
      ? { modelReasoningEffort: undefined, reasoningEffort: undefined }
      : { [thinkingEffortKeyForRuntime(runtimeType)]: undefined };
  }

  function updateFallbackModels(next: ModelFallbackConfig[]) {
    const normalized = normalizeModelFallbacksForEditor(
      next,
      primaryModelFallbackKey(agentRuntimeType, currentModelId),
    );
    if (isCreate) {
      set!({ modelFallbacks: normalized });
    } else {
      mark("agentRuntimeConfig", "modelFallbacks", normalized);
    }
  }

  function renderPromptTemplate() {
    return (
      <>
        <Field label="Prompt Template" hint={help.promptTemplate}>
          <MarkdownEditor
            value={isCreate
              ? val!.promptTemplate
              : eff("agentRuntimeConfig", "promptTemplate", String(config.promptTemplate ?? ""))}
            onChange={(value) => isCreate
              ? set!({ promptTemplate: value })
              : mark("agentRuntimeConfig", "promptTemplate", value ?? "")}
            placeholder={isCreate
              ? "# SOUL.md\n\nYou are agent {{ agent.name }}. Your role is {{ agent.role }}..."
              : "Use this only for compact per-run task framing..."}
            contentClassName="min-h-[88px] text-sm font-mono"
            imageUploadHandler={async (file) => {
              const namespace = isCreate ? "agents/drafts/prompt-template" : `agents/${props.agent.id}/prompt-template`;
              const asset = await uploadMarkdownImage.mutateAsync({ file, namespace });
              return asset.contentPath;
            }}
          />
        </Field>
        <div
          data-testid="prompt-template-helper"
          className="rounded-md border border-border/70 bg-muted/40 px-3 py-2 text-xs text-muted-foreground"
        >
          {isCreate
            ? "For new local agents, Rudder materializes this as SOUL.md in the managed instructions bundle. Define role, scope, responsibilities, boundaries, and voice; leave Rudder's shared operating contract out."
            : "Prompt template is replayed on every heartbeat for existing runtime configs. Keep it compact and dynamic to avoid recurring token cost and cache churn."}
        </div>
      </>
    );
  }

  function renderRunPolicy() {
    const enabled = isCreate ? val!.heartbeatEnabled : eff("heartbeat", "enabled", heartbeat.enabled !== false);
    return (
      <>
        <ToggleWithNumber
          label="Heartbeat on interval"
          description={help.heartbeatInterval}
          checked={enabled}
          onCheckedChange={(v) => isCreate ? set!({ heartbeatEnabled: v }) : mark("heartbeat", "enabled", v)}
          number={isCreate ? val!.intervalSec : eff("heartbeat", "intervalSec", Number(heartbeat.intervalSec ?? 300))}
          onNumberChange={(v) => isCreate ? set!({ intervalSec: v }) : mark("heartbeat", "intervalSec", v)}
          numberLabel="sec"
          numberPrefix="Run heartbeat every"
          showNumber={enabled}
        />
        <Field label="Agent run concurrency" description={help.maxConcurrentRuns}>
          <DraftNumberInput
            value={isCreate
              ? val!.maxConcurrentRuns
              : eff("heartbeat", "maxConcurrentRuns", Number(heartbeat.maxConcurrentRuns ?? AGENT_RUN_CONCURRENCY_DEFAULT))}
            onCommit={(v) => isCreate ? set!({ maxConcurrentRuns: v }) : mark("heartbeat", "maxConcurrentRuns", v)}
            immediate
            min={AGENT_RUN_CONCURRENCY_MIN}
            max={AGENT_RUN_CONCURRENCY_MAX}
            step={1}
            aria-label="Agent run concurrency"
            className={inputClass}
          />
        </Field>
        <ToggleField
          label="Preflight before timer run"
          description={help.heartbeatPreflight}
          checked={isCreate
            ? val!.preflightEnabled
            : eff("heartbeat", "preflightEnabled", heartbeat.preflightEnabled !== false && heartbeat.timerPreflightEnabled !== false)}
          onChange={(v) => isCreate ? set!({ preflightEnabled: v }) : mark("heartbeat", "preflightEnabled", v)}
        />
      </>
    );
  }

  return (
    <div className={cn("relative", cards && "space-y-6")}>
      {/* ---- Floating Save button (edit mode, when dirty) ---- */}
      {isDirty && !props.hideInlineSave && (
        <div className="sticky top-0 z-10 flex items-center justify-end px-4 py-2 bg-background/90 backdrop-blur-sm border-b border-primary/20">
          <div className="flex items-center gap-3">
            <span className="text-xs text-muted-foreground">Unsaved changes</span>
            <Button
              size="sm"
              onClick={handleSave}
              disabled={!isCreate && props.isSaving}
            >
              {!isCreate && props.isSaving ? "Saving..." : "Save"}
            </Button>
          </div>
        </div>
      )}

      {/* ---- Identity (edit only) ---- */}
      {!isCreate && (
        <div className={cn(!cards && "border-b border-border")}>
          {cards
            ? <h3 className="text-sm font-medium mb-3">Identity</h3>
            : <div className="px-4 py-2 text-xs font-medium text-muted-foreground">Identity</div>
          }
          <div className={cn(cards ? "border border-border rounded-lg p-4 space-y-3" : "px-4 pb-3 space-y-3")}>
            <Field label="Name" hint={help.name}>
              <DraftInput
                value={eff("identity", "name", props.agent.name)}
                onCommit={(v) => mark("identity", "name", v)}
                immediate
                className={inputClass}
                placeholder="Agent name"
              />
            </Field>
            <Field label="Title" hint={help.title}>
              <DraftInput
                value={eff("identity", "title", props.agent.title ?? "")}
                onCommit={(v) => mark("identity", "title", v || null)}
                immediate
                className={inputClass}
                placeholder="e.g. VP of Engineering"
              />
            </Field>
            <Field label="Capabilities" hint={help.capabilities}>
              <MarkdownEditor
                value={eff("identity", "capabilities", props.agent.capabilities ?? "")}
                onChange={(v) => mark("identity", "capabilities", v || null)}
                placeholder="Describe what this agent can do..."
                contentClassName="min-h-[44px] text-sm font-mono"
                imageUploadHandler={async (file) => {
                  const asset = await uploadMarkdownImage.mutateAsync({
                    file,
                    namespace: `agents/${props.agent.id}/capabilities`,
                  });
                  return asset.contentPath;
                }}
              />
            </Field>
            {isLocal && !props.hidePromptTemplate && renderPromptTemplate()}
          </div>
        </div>
      )}

      {/* ---- Agent runtime ---- */}
      <div className={cn(!cards && (isCreate ? "border-t border-border" : "border-b border-border"))}>
        <div className={cn(cards ? "flex items-center justify-between mb-3" : "px-4 py-2 flex items-center justify-between gap-2")}>
          {cards
            ? <h3 className="text-sm font-medium">Agent Runtime</h3>
            : <span className="text-xs font-medium text-muted-foreground">Agent Runtime</span>
          }
          {showAdapterTestEnvironmentButton && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="h-7 px-2.5 text-xs"
              onClick={() => testRuntimeChain.mutate()}
              disabled={testRuntimeChain.isPending || !selectedOrganizationId}
            >
              {testRuntimeChain.isPending ? "Testing runtime chain..." : "Test runtime chain"}
            </Button>
          )}
        </div>
        <div className={cn(cards ? "border border-border rounded-lg p-4 space-y-3" : "px-4 pb-3 space-y-3")}>
          {testRuntimeChain.error && (
            <div className="rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive">
              {testRuntimeChain.error instanceof Error
                ? testRuntimeChain.error.message
                : "Runtime chain environment test failed"}
            </div>
          )}

          {testRuntimeChain.data && (
            <div className="space-y-2">
              <div className="text-xs font-medium text-muted-foreground">Runtime chain environment</div>
              {renderEnvironmentResults(testRuntimeChain.data)}
            </div>
          )}

          <RuntimeChain
            items={runtimeChainItems}
            sensors={runtimeChainSensors}
            onReorder={applyRuntimeChainReorder}
            testing={testRuntimeChain.isPending}
            results={runtimeEnvironmentResultsByKey}
            clearEffort={clearEffort}
            cardContext={(_runtimeType, index) => ({
              selectedOrganizationId,
              externalModels: index === 0 ? externalModels : undefined,
              availableSecrets,
              onCreateSecret: (name, value) => createSecret.mutateAsync({ name, value }),
              hideInstructionsFile,
              adapterAvailability,
              triggerTestId: index === 0 ? "agent-primary-model" : `agent-fallback-model-${index}`,
            })}
            primary={{
              runtimeType: agentRuntimeType,
              model: currentModelId,
              config: currentPrimaryRuntimeConfig,
              hideRuntimeType: !showAdapterTypeField,
              createValues: val,
              createSet: set,
              onRuntimeTypeChange: (nextRuntimeType) => {
                if (isCreate) {
                  set!(createValuesForRuntime(nextRuntimeType, "create"));
                  return;
                }
                setOverlay((prev) => ({
                  ...prev,
                  agentRuntimeType: nextRuntimeType,
                  agentRuntimeConfig: {
                    ...defaultConfigForRuntime(nextRuntimeType),
                    ...(nextRuntimeType === "hermes_local" ? {} : { modelFallbacks: [] }),
                  },
                }));
              },
              onModelChange: (model, clearThinkingEffort) => {
                const modelFallbacks = normalizeModelFallbacksForEditor(
                  currentFallbackModels,
                  primaryModelFallbackKey(agentRuntimeType, model),
                );
                if (isCreate) {
                  set!({ model, modelFallbacks, ...(clearThinkingEffort ? { thinkingEffort: "" } : {}) });
                } else {
                  markAgentRuntimeConfigPatch({
                    model: model || undefined,
                    modelFallbacks,
                    ...(clearThinkingEffort ? clearEffort(agentRuntimeType) : {}),
                  });
                }
              },
              onConfigFieldChange: (field, value) => isCreate
                ? set!({ [field]: value })
                : mark("agentRuntimeConfig", field, value),
              onConfigPatchChange: (patch) => isCreate ? set!(patch) : markAgentRuntimeConfigPatch(patch),
            }}
            fallbacks={currentFallbackModels}
            onFallbacksChange={updateFallbackModels}
            onAddFallback={() => updateFallbackModels([
              ...currentFallbackModels,
              defaultFallbackItemForChain(agentRuntimeType, currentFallbackModels),
            ])}
          />

          {fetchedModelsError && (
            <p className="text-xs text-destructive">
              {fetchedModelsError instanceof Error
                ? fetchedModelsError.message
                : "Failed to load runtime models."}
            </p>
          )}

          {/* Prompt template (create mode only — edit mode shows this in Identity) */}
          {isLocal && isCreate && renderPromptTemplate()}
        </div>

      </div>

      {/* ---- Run Policy ---- */}
      {(!isCreate || showCreateRunPolicySection) && (
        <div className={cn(!cards && "border-b border-border")}>
          {cards
            ? <h3 className="text-sm font-medium flex items-center gap-2 mb-3"><Heart className="h-3 w-3" /> Run Policy</h3>
            : <div className="px-4 py-2 text-xs font-medium text-muted-foreground flex items-center gap-2"><Heart className="h-3 w-3" /> Run Policy</div>
          }
          {isCreate ? (
            <div className={cn(cards ? "border border-border rounded-lg p-4 space-y-3" : "px-4 pb-3 space-y-3")}>
              {renderRunPolicy()}
            </div>
          ) : (
            <div className={cn(cards ? "border border-border rounded-lg overflow-hidden" : "")}>
              <div className={cn(cards ? "p-4 space-y-3" : "px-4 pb-3 space-y-3")}>
                {renderRunPolicy()}
              </div>
              <CollapsibleSection
                title="Advanced Run Policy"
                bordered={cards}
                open={runPolicyAdvancedOpen}
                onToggle={() => setRunPolicyAdvancedOpen(!runPolicyAdvancedOpen)}
              >
                <div className="space-y-3">
                  <ToggleField
                    label="Wake on demand"
                    description={help.wakeOnDemand}
                    checked={eff(
                      "heartbeat",
                      "wakeOnDemand",
                      heartbeat.wakeOnDemand !== false,
                    )}
                    onChange={(v) => mark("heartbeat", "wakeOnDemand", v)}
                  />
                  <Field label="Cooldown (sec)" description={help.cooldownSec}>
                    <DraftNumberInput
                      value={eff(
                        "heartbeat",
                        "cooldownSec",
                        Number(heartbeat.cooldownSec ?? 10),
                      )}
                      onCommit={(v) => mark("heartbeat", "cooldownSec", v)}
                      immediate
                      className={inputClass}
                    />
                  </Field>
                </div>
              </CollapsibleSection>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
