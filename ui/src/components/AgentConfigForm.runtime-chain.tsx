import {
  closestCenter,
  DndContext,
  KeyboardSensor,
  PointerSensor,
  useSensor,
  useSensors,
  type DragEndEvent,
} from "@dnd-kit/core";
import {
  horizontalListSortingStrategy,
  SortableContext,
  sortableKeyboardCoordinates,
} from "@dnd-kit/sortable";
import type { ModelFallbackConfig } from "@rudderhq/agent-runtime-utils";
import { Plus } from "lucide-react";
import { agentsApi } from "../api/agents";
import { cn } from "../lib/utils";
import {
  AdapterEnvironmentError,
  AdapterEnvironmentResult,
  SortableRuntimeProviderCard,
  type RuntimeProviderCardProps,
} from "./AgentConfigForm.environment";
import {
  applyRuntimeChainOrder,
  defaultFallbackForRuntime,
  formatRuntimeEnvironmentLabel,
  runtimeProviderItemClassName,
  runtimeProviderRailClassName,
  type RuntimeChainItem,
  type RuntimeEnvironmentTestItemResult,
  type RuntimeEnvironmentTestTarget,
} from "./AgentConfigForm.helpers";

export function runtimeEnvironmentTargets(
  runtimeType: string,
  model: string,
  config: Record<string, unknown>,
  fallbacks: ModelFallbackConfig[],
): RuntimeEnvironmentTestTarget[] {
  return [
    { key: "primary", title: "Primary", runtimeType, model, config },
    ...fallbacks.map((fallback, index) => ({
      key: `fallback-${index}`,
      title: `Fallback ${index + 1}`,
      runtimeType: fallback.agentRuntimeType,
      model: fallback.model,
      config: {
        ...fallback.config,
        ...(fallback.model ? { model: fallback.model } : {}),
      },
    })),
  ];
}

export async function testRuntimeTargets(orgId: string, targets: RuntimeEnvironmentTestTarget[]) {
  const results: RuntimeEnvironmentTestItemResult[] = [];
  for (const target of targets) {
    try {
      const result = await agentsApi.testEnvironment(orgId, target.runtimeType, {
        agentRuntimeConfig: target.config,
      });
      results.push({ ...target, result });
    } catch (error) {
      results.push({ ...target, error: error instanceof Error ? error : new Error(String(error)) });
    }
  }
  return results;
}

export function renderEnvironmentResults(results: RuntimeEnvironmentTestItemResult[]) {
  return results.map((item) => {
    const label = formatRuntimeEnvironmentLabel(item);
    return item.result ? (
      <AdapterEnvironmentResult key={item.key} result={item.result} label={label} />
    ) : (
      <AdapterEnvironmentError key={item.key} label={label} message={item.error?.message ?? "Environment test failed"} />
    );
  });
}

export function useRuntimeChainSensors() {
  return useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 6 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  );
}

type CardContext = Pick<RuntimeProviderCardProps,
  "selectedOrganizationId" | "externalModels" | "availableSecrets" | "onCreateSecret" |
  "hideInstructionsFile" | "adapterAvailability" | "runtimeTypeLabel" | "runtimeTypeHint" | "triggerTestId"
>;
type PrimaryCard = Pick<RuntimeProviderCardProps,
  "runtimeType" | "model" | "config" | "hideRuntimeType" | "createValues" | "createSet" |
  "onRuntimeTypeChange" | "onModelChange" | "onConfigFieldChange" | "onConfigPatchChange"
>;

interface RuntimeChainProps {
  items: RuntimeChainItem[];
  sensors: ReturnType<typeof useRuntimeChainSensors>;
  onReorder: (next: ReturnType<typeof applyRuntimeChainOrder>) => void;
  cardContext: (runtimeType: string, index: number) => CardContext;
  primary: PrimaryCard;
  fallbacks: ModelFallbackConfig[];
  onFallbacksChange: (next: ModelFallbackConfig[]) => void;
  onAddFallback: () => void;
  clearEffort: (runtimeType: string) => Record<string, unknown>;
  results: Map<string, RuntimeEnvironmentTestItemResult>;
  testing: boolean;
  disabled?: boolean;
}

export function RuntimeChain({
  items, sensors, onReorder, cardContext, primary, fallbacks, onFallbacksChange, onAddFallback,
  clearEffort, results, testing, disabled,
}: RuntimeChainProps) {
  function handleDragEnd(event: DragEndEvent) {
    const overId = event.over?.id;
    if (!overId || event.active.id === overId) return;
    onReorder(applyRuntimeChainOrder(items, String(event.active.id), String(overId)));
  }

  function fallbackCard(index: number): RuntimeProviderCardProps | null {
    const fallback = fallbacks[index];
    if (!fallback) return null;

    function replace(next: ModelFallbackConfig) {
      const updated = [...fallbacks];
      updated[index] = next;
      onFallbacksChange(updated);
    }

    function patchConfig(patch: Record<string, unknown>) {
      replace({ ...fallback, config: { ...fallback.config, ...patch } });
    }

    return {
      title: `Fallback ${index + 1}`,
      runtimeType: fallback.agentRuntimeType,
      model: fallback.model,
      config: { ...fallback.config, model: fallback.model },
      ...cardContext(fallback.agentRuntimeType, index + 1),
      onRemove: () => onFallbacksChange(fallbacks.filter((_, itemIndex) => itemIndex !== index)),
      onRuntimeTypeChange: (runtimeType) => replace(defaultFallbackForRuntime(runtimeType)),
      onModelChange: (model, clearThinkingEffort) => replace({
        ...fallback,
        model,
        config: {
          ...fallback.config,
          model,
          ...(clearThinkingEffort ? clearEffort(fallback.agentRuntimeType) : {}),
        },
      }),
      onConfigFieldChange: (field, value) => patchConfig({ [field]: value }),
      onConfigPatchChange: patchConfig,
    };
  }

  return (
    <DndContext sensors={sensors} collisionDetection={closestCenter} onDragEnd={handleDragEnd}>
      <SortableContext items={items.map((item) => item.id)} strategy={horizontalListSortingStrategy}>
        <div className={runtimeProviderRailClassName}>
          {items.map((item, index) => {
            const card = index === 0
              ? { title: "Primary", ...primary, ...cardContext(primary.runtimeType, index) }
              : fallbackCard(index - 1);
            if (!card) return null;
            const result = results.get(item.id);
            return (
              <SortableRuntimeProviderCard
                key={item.id}
                sortableId={item.id}
                canDrag={items.length > 1}
                className={runtimeProviderItemClassName}
                {...card}
                environmentStatus={testing ? "testing" : result?.error ? "error" : result?.result?.status}
                disabled={disabled}
              />
            );
          })}
          <button
            type="button"
            className={cn(
              runtimeProviderItemClassName,
              "min-h-[180px] rounded-lg border border-dashed border-border/80 px-4 py-4 text-left transition-colors hover:border-primary/50 hover:bg-accent/30",
              disabled && "cursor-not-allowed opacity-50 hover:border-border/80 hover:bg-transparent",
            )}
            disabled={disabled}
            onClick={onAddFallback}
          >
            <div className="flex h-full min-h-[140px] flex-col items-center justify-center gap-2 text-sm text-muted-foreground">
              <span className="rounded-full border border-border p-2">
                <Plus className="h-4 w-4" />
              </span>
              <span>Add fallback model</span>
            </div>
          </button>
        </div>
      </SortableContext>
    </DndContext>
  );
}
