import type { SidePanelTarget } from "./side-panel-targets";

export const MAIN_WORKBENCH_BROWSER_CAPACITY = 8;

type MainWorkbenchTargetKind =
  | "automation"
  | "browser"
  | "library_directory"
  | "library_document"
  | "library_entry"
  | "library_file"
  | "local_app";

/**
 * A target that can occupy the Main Workbench. Its view instance is required
 * because canonical resource identity and Browser URL never identify a tab.
 */
export type MainWorkbenchTarget = Extract<
  SidePanelTarget,
  { kind: MainWorkbenchTargetKind }
> & {
  viewInstanceId: string;
};

export type MainWorkbenchRuntimeHost =
  | { kind: "side"; contextKey: string }
  | { kind: "transferring" }
  | { kind: "main"; organizationId: string }
  | { kind: "parked" }
  | { kind: "crashed" }
  | { kind: "disposed" };

export type MainWorkbenchRuntimeRecord = {
  id: string;
  organizationId: string;
  viewInstanceId: string;
  targetKind: MainWorkbenchTargetKind;
  target: MainWorkbenchTarget;
  host: MainWorkbenchRuntimeHost;
};

export type MainWorkbenchRuntimeDraft = Omit<
  MainWorkbenchRuntimeRecord,
  "organizationId"
>;

/**
 * Saved View identity is only an optional binding. The organization and view
 * instance together are the tab identity, while runtime identity is separate.
 */
export type MainWorkbenchTab = {
  organizationId: string;
  viewInstanceId: string;
  savedViewId: string | null;
  target: MainWorkbenchTarget;
  originContextKey: string;
  runtimeId: string;
};

export type MainWorkbenchTabDraft = Omit<
  MainWorkbenchTab,
  "organizationId" | "savedViewId"
>;

export type MainWorkbenchPromotionSourceSnapshot = {
  viewInstanceId: string;
  savedViewId: string | null;
  sourceRevision: number;
  target: MainWorkbenchTarget;
  originContextKey: string;
  runtimeId: string;
};

type MainWorkbenchPromotionBase = {
  id: string;
  organizationId: string;
  clientMutationId: string;
  source: MainWorkbenchPromotionSourceSnapshot;
};

type MainWorkbenchPendingPromotion = MainWorkbenchPromotionBase & {
  status: "pending";
};

type MainWorkbenchReconcilingPromotion = MainWorkbenchPromotionBase & {
  status: "reconciling";
};

type MainWorkbenchServerFailedPromotion = MainWorkbenchPromotionBase & {
  status: "server_failed";
  error: string;
};

type MainWorkbenchCommitUnknownPromotion = MainWorkbenchPromotionBase & {
  status: "commit_unknown";
  error: string;
};

type MainWorkbenchClaimFailedPromotion = MainWorkbenchPromotionBase & {
  status: "claim_failed";
  savedViewId: string;
  error: string;
};

type MainWorkbenchClaimingPromotion = MainWorkbenchPromotionBase & {
  status: "claiming";
  savedViewId: string;
};

type MainWorkbenchDetachingPromotion = MainWorkbenchPromotionBase & {
  status: "detaching";
  savedViewId: string;
  rollback: {
    activeViewInstanceId: string | null;
    tab: MainWorkbenchTab | null;
  };
};

/**
 * Successful promotion has no residual attempt record: the resulting tab and
 * its `main` runtime host are the success state. Failures stay here for retry.
 */
export type MainWorkbenchPromotion =
  | MainWorkbenchPendingPromotion
  | MainWorkbenchReconcilingPromotion
  | MainWorkbenchServerFailedPromotion
  | MainWorkbenchCommitUnknownPromotion
  | MainWorkbenchClaimFailedPromotion
  | MainWorkbenchClaimingPromotion
  | MainWorkbenchDetachingPromotion;

export type MainWorkbenchOrganizationState = {
  activeViewInstanceId: string | null;
  tabOrder: string[];
  tabsByViewInstanceId: Record<string, MainWorkbenchTab>;
  runtimesById: Record<string, MainWorkbenchRuntimeRecord>;
  promotionsById: Record<string, MainWorkbenchPromotion>;
};

export type MainWorkbenchState = {
  organizations: Record<string, MainWorkbenchOrganizationState>;
};

type TabIdentity = { viewInstanceId: string };
type TabBinding = TabIdentity & { savedViewId: string };
type TabTarget = TabIdentity & {
  runtimeId: string;
  target: MainWorkbenchTarget;
};

type PromotionRevision = {
  promotionId: string;
  expectedSourceRevision: number;
};

type SavedViewRevision = PromotionRevision & { savedViewId: string };
type RetryRevision = PromotionRevision & { nextSourceRevision: number };

type ActionPayloads = {
  "saved-tab/open": { savedViewId: string; tab: MainWorkbenchTabDraft };
  "session-tab/create": { tab: MainWorkbenchTabDraft };
  "tab/focus": TabIdentity;
  "tab/reorder": TabIdentity & { toIndex: number };
  "tab/bind-saved-view": TabBinding;
  "tab/unbind-saved-view": TabBinding;
  "tab/close": TabIdentity;
  "tab/update-target": TabTarget;
  "runtime/admit": { runtime: MainWorkbenchRuntimeDraft };
  "runtime/set-host": { runtimeId: string; host: MainWorkbenchRuntimeHost };
  "runtime/update-target": TabTarget;
  "promotion/start": {
    promotionId: string;
    source: MainWorkbenchPromotionSourceSnapshot;
    clientMutationId: string;
  };
  "promotion/server-commit": SavedViewRevision;
  "promotion/claim": SavedViewRevision;
  "promotion/detach-succeed": SavedViewRevision;
  "promotion/detach-fail": SavedViewRevision & { error: string };
  "promotion/server-fail": PromotionRevision & { error: string };
  "promotion/timeout": PromotionRevision & { error: string };
  "promotion/retry": RetryRevision;
  "promotion/reconcile": RetryRevision;
  "promotion/claim-fail": SavedViewRevision & { error: string };
  "promotion/claim-retry": RetryRevision;
  "promotion/discard": PromotionRevision;
  "promotion/cancel-saved-view": SavedViewRevision;
};

type ActionOf<T extends keyof ActionPayloads> = {
  [K in T]: { type: K; organizationId: string } & ActionPayloads[K];
}[T];

export type MainWorkbenchAction = ActionOf<keyof ActionPayloads>;

function emptyOrganizationState(): MainWorkbenchOrganizationState {
  return {
    activeViewInstanceId: null,
    tabOrder: [],
    tabsByViewInstanceId: {},
    runtimesById: {},
    promotionsById: {},
  };
}

export function createMainWorkbenchState(): MainWorkbenchState {
  return { organizations: {} };
}

function isLiveRuntimeHost(host: MainWorkbenchRuntimeHost): boolean {
  return host.kind === "side"
    || host.kind === "transferring"
    || host.kind === "main"
    || host.kind === "parked";
}

export function mainWorkbenchLiveBrowserCount(
  state: MainWorkbenchState,
  organizationId: string,
): number {
  const organization = state.organizations[organizationId];
  return organization ? organizationLiveBrowserCount(organization) : 0;
}

function organizationLiveBrowserCount(
  organization: MainWorkbenchOrganizationState,
): number {
  return Object.values(organization.runtimesById).filter(
    (runtime) => runtime.targetKind === "browser" && isLiveRuntimeHost(runtime.host),
  ).length;
}

function hostsEqual(
  left: MainWorkbenchRuntimeHost,
  right: MainWorkbenchRuntimeHost,
): boolean {
  if (left.kind !== right.kind) return false;
  if (left.kind === "side" && right.kind === "side") {
    return left.contextKey === right.contextKey;
  }
  if (left.kind === "main" && right.kind === "main") {
    return left.organizationId === right.organizationId;
  }
  return true;
}

function runtimeCanUseHost(
  organization: MainWorkbenchOrganizationState,
  organizationId: string,
  runtime: MainWorkbenchRuntimeDraft,
): boolean {
  if (
    !runtime.id
    || !runtime.viewInstanceId
    || runtime.target.viewInstanceId !== runtime.viewInstanceId
    || runtime.target.kind !== runtime.targetKind
    || (runtime.host.kind === "main" && runtime.host.organizationId !== organizationId)
  ) {
    return false;
  }

  const existing = organization.runtimesById[runtime.id];
  if (
    existing
    && (
      existing.viewInstanceId !== runtime.viewInstanceId
      || existing.targetKind !== runtime.targetKind
    )
  ) {
    return false;
  }

  const addsLiveBrowser = runtime.targetKind === "browser"
    && isLiveRuntimeHost(runtime.host)
    && !(existing?.targetKind === "browser" && isLiveRuntimeHost(existing.host));
  if (
    addsLiveBrowser
    && organizationLiveBrowserCount(organization) >= MAIN_WORKBENCH_BROWSER_CAPACITY
  ) {
    return false;
  }

  const conflictsWithLiveView = isLiveRuntimeHost(runtime.host)
    && Object.values(organization.runtimesById).some((candidate) => (
      candidate.id !== runtime.id
      && candidate.viewInstanceId === runtime.viewInstanceId
      && isLiveRuntimeHost(candidate.host)
    ));
  return !conflictsWithLiveView;
}

function withRuntime(
  organization: MainWorkbenchOrganizationState,
  organizationId: string,
  runtime: MainWorkbenchRuntimeDraft,
): MainWorkbenchOrganizationState {
  if (!runtimeCanUseHost(organization, organizationId, runtime)) return organization;

  const existing = organization.runtimesById[runtime.id];
  if (existing && hostsEqual(existing.host, runtime.host)) return organization;
  return {
    ...organization,
    runtimesById: {
      ...organization.runtimesById,
      [runtime.id]: {
        ...runtime,
        organizationId,
        target: existing?.target ?? cloneTarget(runtime.target),
        host: { ...runtime.host },
      },
    },
  };
}

function setRuntimeHost(
  organization: MainWorkbenchOrganizationState,
  organizationId: string,
  runtimeId: string,
  host: MainWorkbenchRuntimeHost,
): MainWorkbenchOrganizationState {
  const runtime = organization.runtimesById[runtimeId];
  if (!runtime) return organization;
  const { id, viewInstanceId, targetKind, target } = runtime;
  return withRuntime(organization, organizationId, { id, viewInstanceId, targetKind, target, host });
}

function cloneTarget(target: MainWorkbenchTarget): MainWorkbenchTarget {
  if (target.kind !== "browser" || !target.savedViewRecovery) {
    return { ...target };
  }
  return {
    ...target,
    savedViewRecovery: {
      ...target.savedViewRecovery,
      persistedMetadata: {
        ...target.savedViewRecovery.persistedMetadata,
        target: {
          ...target.savedViewRecovery.persistedMetadata.target,
        },
      },
    },
  };
}

function validTabDraft(tab: MainWorkbenchTabDraft): boolean {
  return Boolean(
    tab.viewInstanceId
    && tab.runtimeId
    && tab.originContextKey
    && tab.target.viewInstanceId === tab.viewInstanceId,
  );
}

type OpenTabResult = {
  organization: MainWorkbenchOrganizationState;
  outcome:
    | "already_satisfied"
    | "binding_conflict"
    | "focused_existing_binding"
    | "opened"
    | "rejected";
};

function tabBoundToSavedView(
  organization: MainWorkbenchOrganizationState,
  savedViewId: string,
): MainWorkbenchTab | null {
  return Object.values(organization.tabsByViewInstanceId).find(
    (tab) => tab.savedViewId === savedViewId,
  ) ?? null;
}

function focusTab(
  organization: MainWorkbenchOrganizationState,
  viewInstanceId: string,
): MainWorkbenchOrganizationState {
  return organization.activeViewInstanceId === viewInstanceId
    ? organization
    : { ...organization, activeViewInstanceId: viewInstanceId };
}

function openTab(
  organization: MainWorkbenchOrganizationState,
  organizationId: string,
  tab: MainWorkbenchTabDraft,
  savedViewId: string | null,
): OpenTabResult {
  if (!validTabDraft(tab) || (savedViewId !== null && !savedViewId)) {
    return { organization, outcome: "rejected" };
  }

  const boundTab = savedViewId ? tabBoundToSavedView(organization, savedViewId) : null;
  if (boundTab && boundTab.viewInstanceId !== tab.viewInstanceId) {
    return {
      organization: focusTab(organization, boundTab.viewInstanceId),
      outcome: "focused_existing_binding",
    };
  }

  const existingTab = organization.tabsByViewInstanceId[tab.viewInstanceId];
  if (existingTab) {
    const bindingConflict = savedViewId !== null
      && existingTab.savedViewId !== null
      && existingTab.savedViewId !== savedViewId;
    const bindingMatches = savedViewId === null
      || existingTab.savedViewId === savedViewId;
    const activeMatches = organization.activeViewInstanceId === tab.viewInstanceId;
    if (bindingMatches && activeMatches) {
      return { organization, outcome: "already_satisfied" };
    }
    const nextOrganization = {
      ...organization,
      activeViewInstanceId: tab.viewInstanceId,
      tabsByViewInstanceId: savedViewId === null
        || bindingMatches
        || bindingConflict
        ? organization.tabsByViewInstanceId
        : {
            ...organization.tabsByViewInstanceId,
            [tab.viewInstanceId]: {
              ...existingTab,
              savedViewId,
            },
          },
    };
    return {
      organization: nextOrganization,
      outcome: bindingConflict ? "binding_conflict" : "already_satisfied",
    };
  }

  const runtime: MainWorkbenchRuntimeDraft = {
    id: tab.runtimeId,
    viewInstanceId: tab.viewInstanceId,
    targetKind: tab.target.kind,
    target: tab.target,
    host: { kind: "main", organizationId },
  };
  if (!runtimeCanUseHost(organization, organizationId, runtime)) {
    return { organization, outcome: "rejected" };
  }
  const withMainRuntime = withRuntime(organization, organizationId, runtime);
  return {
    organization: {
      ...withMainRuntime,
      activeViewInstanceId: tab.viewInstanceId,
      tabOrder: [...withMainRuntime.tabOrder, tab.viewInstanceId],
      tabsByViewInstanceId: {
        ...withMainRuntime.tabsByViewInstanceId,
        [tab.viewInstanceId]: {
          organizationId,
          viewInstanceId: tab.viewInstanceId,
          savedViewId,
          target: cloneTarget(tab.target),
          originContextKey: tab.originContextKey,
          runtimeId: tab.runtimeId,
        },
      },
    },
    outcome: "opened",
  };
}

type OrganizationTransition = (
  organization: MainWorkbenchOrganizationState,
) => MainWorkbenchOrganizationState;

function updateOrganization(
  state: MainWorkbenchState,
  organizationId: string,
  update: OrganizationTransition,
): MainWorkbenchState {
  if (!organizationId) return state;
  const organization = state.organizations[organizationId] ?? emptyOrganizationState();
  const nextOrganization = update(organization);
  if (nextOrganization === organization) return state;
  return {
    ...state,
    organizations: {
      ...state.organizations,
      [organizationId]: nextOrganization,
    },
  };
}

function updateBinding(
  organization: MainWorkbenchOrganizationState,
  { type, viewInstanceId, savedViewId }: ActionOf<"tab/bind-saved-view" | "tab/unbind-saved-view">,
): MainWorkbenchOrganizationState {
  const tab = organization.tabsByViewInstanceId[viewInstanceId];
  if (!tab) return organization;
  if (type === "tab/bind-saved-view") {
    if (!savedViewId || tab.savedViewId !== null || tabBoundToSavedView(organization, savedViewId)) {
      return organization;
    }
  } else if (tab.savedViewId !== savedViewId) {
    return organization;
  }
  return {
    ...organization,
    tabsByViewInstanceId: {
      ...organization.tabsByViewInstanceId,
      [viewInstanceId]: {
        ...tab,
        savedViewId: type === "tab/bind-saved-view" ? savedViewId : null,
      },
    },
  };
}

function closeTab(
  organization: MainWorkbenchOrganizationState,
  organizationId: string,
  viewInstanceId: string,
): MainWorkbenchOrganizationState {
  const tab = organization.tabsByViewInstanceId[viewInstanceId];
  if (!tab) return organization;
  const closedIndex = organization.tabOrder.indexOf(viewInstanceId);
  const tabOrder = organization.tabOrder.filter((candidate) => candidate !== viewInstanceId);
  const { [viewInstanceId]: _closed, ...tabsByViewInstanceId } = organization.tabsByViewInstanceId;
  const withDisposedRuntime = withRuntime(organization, organizationId, {
    id: tab.runtimeId,
    viewInstanceId: tab.viewInstanceId,
    targetKind: tab.target.kind,
    target: organization.runtimesById[tab.runtimeId]?.target ?? tab.target,
    host: { kind: "disposed" },
  });
  const activeViewInstanceId = organization.activeViewInstanceId === viewInstanceId
    ? tabOrder[Math.min(Math.max(closedIndex, 0), tabOrder.length - 1)] ?? null
    : organization.activeViewInstanceId;
  return {
    ...withDisposedRuntime,
    activeViewInstanceId,
    tabOrder,
    tabsByViewInstanceId,
  };
}

function reorderTab(
  organization: MainWorkbenchOrganizationState,
  viewInstanceId: string,
  toIndex: number,
): MainWorkbenchOrganizationState {
  const fromIndex = organization.tabOrder.indexOf(viewInstanceId);
  if (fromIndex < 0 || !Number.isFinite(toIndex)) return organization;
  const boundedIndex = Math.max(
    0,
    Math.min(Math.trunc(toIndex), organization.tabOrder.length - 1),
  );
  if (fromIndex === boundedIndex) return organization;
  const tabOrder = [...organization.tabOrder];
  tabOrder.splice(fromIndex, 1);
  tabOrder.splice(boundedIndex, 0, viewInstanceId);
  return { ...organization, tabOrder };
}

function clonePromotionSource(
  source: MainWorkbenchPromotionSourceSnapshot,
): MainWorkbenchPromotionSourceSnapshot {
  return {
    ...source,
    target: cloneTarget(source.target),
  };
}

function validSourceRevision(sourceRevision: number): boolean {
  return Number.isInteger(sourceRevision) && sourceRevision >= 0;
}

function promotionIsInFlight(
  promotion: MainWorkbenchPromotion,
): promotion is MainWorkbenchPendingPromotion
  | MainWorkbenchReconcilingPromotion
  | MainWorkbenchClaimingPromotion
  | MainWorkbenchDetachingPromotion {
  return promotion.status === "pending"
    || promotion.status === "reconciling"
    || promotion.status === "claiming"
    || promotion.status === "detaching";
}

function withPromotion(
  organization: MainWorkbenchOrganizationState,
  promotionId: string,
  promotion: MainWorkbenchPromotion,
): MainWorkbenchOrganizationState {
  return {
    ...organization,
    promotionsById: { ...organization.promotionsById, [promotionId]: promotion },
  };
}

function startPromotion(
  organization: MainWorkbenchOrganizationState,
  { organizationId, promotionId, source, clientMutationId }: ActionOf<"promotion/start">,
): MainWorkbenchOrganizationState {
  if (
    !promotionId
    || !clientMutationId
    || !validTabDraft(source)
    || !validSourceRevision(source.sourceRevision)
    || organization.promotionsById[promotionId]
    || Object.values(organization.promotionsById).some(
      (promotion) => (
        promotionIsInFlight(promotion)
        && promotion.source.runtimeId === source.runtimeId
      ),
    )
  ) {
    return organization;
  }

  const runtime = organization.runtimesById[source.runtimeId];
  if (
    !runtime
    || runtime.viewInstanceId !== source.viewInstanceId
    || runtime.targetKind !== source.target.kind
    || runtime.host.kind !== "side"
    || runtime.host.contextKey !== source.originContextKey
  ) {
    return organization;
  }

  const transferring = setRuntimeHost(organization, organizationId, source.runtimeId, {
    kind: "transferring",
  });
  return withPromotion(transferring, promotionId, {
    id: promotionId,
    organizationId,
    clientMutationId,
    status: "pending",
    source: clonePromotionSource(source),
  });
}

function restorePromotionSourceHost(
  organization: MainWorkbenchOrganizationState,
  organizationId: string,
  source: MainWorkbenchPromotionSourceSnapshot,
): MainWorkbenchOrganizationState {
  return setRuntimeHost(organization, organizationId, source.runtimeId, {
    kind: "side",
    contextKey: source.originContextKey,
  });
}

function transferringPromotion(
  organization: MainWorkbenchOrganizationState,
  { promotionId, expectedSourceRevision }: PromotionRevision,
): MainWorkbenchPendingPromotion
  | MainWorkbenchReconcilingPromotion
  | MainWorkbenchClaimingPromotion
  | null {
  const promotion = organization.promotionsById[promotionId];
  if (
    !promotion
    || (
      promotion.status !== "pending"
      && promotion.status !== "reconciling"
      && promotion.status !== "claiming"
    )
    || promotion.source.sourceRevision !== expectedSourceRevision
  ) {
    return null;
  }
  const runtime = organization.runtimesById[promotion.source.runtimeId];
  if (
    !runtime
    || runtime.viewInstanceId !== promotion.source.viewInstanceId
    || runtime.targetKind !== promotion.source.target.kind
    || runtime.host.kind !== "transferring"
  ) {
    return null;
  }
  return promotion;
}

type RetryAction = ActionOf<"promotion/retry" | "promotion/reconcile" | "promotion/claim-retry">;

// An uncertain commit supports both a fresh persistence attempt and reconciliation.
// Only a failed claim may reuse an already committed Saved View without persisting.
function retryStep(promotion: MainWorkbenchPromotion, type: RetryAction["type"]) {
  switch (type) {
    case "promotion/retry":
      return promotion.status === "server_failed" || promotion.status === "commit_unknown"
        ? { status: "pending" } as const
        : null;
    case "promotion/reconcile":
      return promotion.status === "commit_unknown" ? { status: "reconciling" } as const : null;
    case "promotion/claim-retry":
      return promotion.status === "claim_failed"
        ? { status: "claiming", savedViewId: promotion.savedViewId } as const
        : null;
  }
}

function retryPromotion(
  organization: MainWorkbenchOrganizationState,
  { type, organizationId, promotionId, expectedSourceRevision, nextSourceRevision }: RetryAction,
): MainWorkbenchOrganizationState {
  const promotion = organization.promotionsById[promotionId];
  if (!promotion) return organization;
  const step = retryStep(promotion, type);
  if (
    !step
    || promotion.source.sourceRevision !== expectedSourceRevision
    || !validSourceRevision(nextSourceRevision)
    || nextSourceRevision <= expectedSourceRevision
  ) {
    return organization;
  }
  const { runtimeId, originContextKey } = promotion.source;
  const runtime = organization.runtimesById[runtimeId];
  if (!runtime || runtime.host.kind !== "side" || runtime.host.contextKey !== originContextKey) {
    return organization;
  }
  const transferring = setRuntimeHost(organization, organizationId, runtimeId, { kind: "transferring" });
  return withPromotion(transferring, promotionId, {
    id: promotion.id,
    organizationId,
    clientMutationId: promotion.clientMutationId,
    ...step,
    source: { ...promotion.source, sourceRevision: nextSourceRevision },
  });
}

function promotionBase(
  organizationId: string,
  { id, clientMutationId, source }: MainWorkbenchPromotion,
): MainWorkbenchPromotionBase {
  return { id, organizationId, clientMutationId, source };
}

function finishPersistence(
  organization: MainWorkbenchOrganizationState,
  action: ActionOf<"promotion/server-commit" | "promotion/server-fail" | "promotion/timeout">,
): MainWorkbenchOrganizationState {
  const promotion = transferringPromotion(organization, action);
  if (!promotion || promotion.status === "claiming") return organization;
  const { organizationId, promotionId } = action;
  const base = promotionBase(organizationId, promotion);
  if (action.type === "promotion/server-commit") {
    if (!action.savedViewId) return organization;
    return withPromotion(organization, promotionId, {
      ...base,
      status: "claiming",
      savedViewId: action.savedViewId,
    });
  }
  const restored = restorePromotionSourceHost(organization, organizationId, promotion.source);
  return withPromotion(restored, promotionId, {
    ...base,
    status: action.type === "promotion/server-fail" ? "server_failed" : "commit_unknown",
    error: action.error,
  });
}

function failClaim(
  organization: MainWorkbenchOrganizationState,
  organizationId: string,
  promotionId: string,
  promotion: MainWorkbenchClaimingPromotion | MainWorkbenchDetachingPromotion,
  error: string,
): MainWorkbenchOrganizationState {
  const restored = restorePromotionSourceHost(organization, organizationId, promotion.source);
  return withPromotion(restored, promotionId, {
    ...promotionBase(organizationId, promotion),
    status: "claim_failed",
    savedViewId: promotion.savedViewId,
    error,
  });
}

function clearPromotion(
  organization: MainWorkbenchOrganizationState,
  promotionId: string,
): MainWorkbenchOrganizationState {
  const { [promotionId]: _completed, ...promotionsById } = organization.promotionsById;
  return {
    ...organization,
    promotionsById,
  };
}

function discardPromotion(
  organization: MainWorkbenchOrganizationState,
  { promotionId, expectedSourceRevision }: PromotionRevision,
): MainWorkbenchOrganizationState {
  const promotion = organization.promotionsById[promotionId];
  if (
    !promotion
    || (
      promotion.status !== "server_failed"
      && promotion.status !== "commit_unknown"
      && promotion.status !== "claim_failed"
    )
    || promotion.source.sourceRevision !== expectedSourceRevision
  ) {
    return organization;
  }
  return clearPromotion(organization, promotionId);
}

function cancelSavedViewPromotion(
  organization: MainWorkbenchOrganizationState,
  action: ActionOf<"promotion/cancel-saved-view">,
): MainWorkbenchOrganizationState {
  const { organizationId, promotionId, savedViewId, expectedSourceRevision } = action;
  const promotion = organization.promotionsById[promotionId];
  if (
    !promotion
    || promotion.source.sourceRevision !== expectedSourceRevision
    || (
      promotion.source.savedViewId !== savedViewId
      && (
        !("savedViewId" in promotion)
        || promotion.savedViewId !== savedViewId
      )
    )
  ) {
    return organization;
  }

  const restored = promotion.status === "detaching"
    ? finishDetach(organization, {
        ...action,
        type: "promotion/detach-fail",
        error: "saved_view_removed",
      })
    : restorePromotionSourceHost(organization, organizationId, promotion.source);
  return clearPromotion(restored, promotionId);
}

function cloneTab(tab: MainWorkbenchTab): MainWorkbenchTab {
  return {
    ...tab,
    target: cloneTarget(tab.target),
  };
}

function claimPromotion(
  organization: MainWorkbenchOrganizationState,
  action: ActionOf<"promotion/claim" | "promotion/claim-fail">,
): MainWorkbenchOrganizationState {
  const { organizationId, promotionId, savedViewId } = action;
  const promotion = transferringPromotion(organization, action);
  if (
    !promotion
    || promotion.status !== "claiming"
    || !savedViewId
    || promotion.savedViewId !== savedViewId
  ) {
    return organization;
  }
  if (action.type === "promotion/claim-fail") {
    return failClaim(organization, organizationId, promotionId, promotion, action.error);
  }

  const { source } = promotion;
  const exactTab = organization.tabsByViewInstanceId[source.viewInstanceId];
  const rollback = {
    activeViewInstanceId: organization.activeViewInstanceId,
    tab: exactTab ? cloneTab(exactTab) : null,
  };
  const conflict = (state: MainWorkbenchOrganizationState, error: string) =>
    failClaim(state, organizationId, promotion.id, promotion, error);
  const savedBinding = tabBoundToSavedView(organization, savedViewId);
  if (savedBinding && savedBinding.viewInstanceId !== source.viewInstanceId) {
    return conflict(focusTab(organization, savedBinding.viewInstanceId), "saved_view_already_bound");
  }
  if (exactTab?.savedViewId && exactTab.savedViewId !== savedViewId) {
    return conflict(focusTab(organization, exactTab.viewInstanceId), "saved_view_binding_conflict");
  }

  let claimed: MainWorkbenchOrganizationState;
  if (exactTab) {
    // Replacing a stale tab's runtime requires its old host to be inactive.
    const replacingRuntime = exactTab.runtimeId !== source.runtimeId;
    if (replacingRuntime) {
      const existing = organization.runtimesById[exactTab.runtimeId];
      if (
        !existing
        || existing.viewInstanceId !== exactTab.viewInstanceId
        || existing.targetKind !== exactTab.target.kind
        || isLiveRuntimeHost(existing.host)
      ) {
        return conflict(organization, "existing_tab_runtime_unavailable");
      }
    }
    const main = setRuntimeHost(organization, organizationId, source.runtimeId, {
      kind: "main",
      organizationId,
    });
    const runtimeId = replacingRuntime
      ? organization.runtimesById[source.runtimeId]!.id
      : exactTab.runtimeId;
    if (replacingRuntime && main.runtimesById[runtimeId]?.host.kind !== "main") {
      return conflict(organization, "existing_tab_runtime_unavailable");
    }
    claimed = {
      ...main,
      activeViewInstanceId: exactTab.viewInstanceId,
      tabsByViewInstanceId: exactTab.savedViewId === savedViewId && exactTab.runtimeId === runtimeId
        ? main.tabsByViewInstanceId
        : {
            ...main.tabsByViewInstanceId,
            [exactTab.viewInstanceId]: {
              ...exactTab,
              savedViewId,
              runtimeId,
              target: cloneTarget(source.target),
              originContextKey: source.originContextKey,
            },
          },
    };
  } else {
    const opened = openTab(organization, organizationId, source, savedViewId);
    if (opened.outcome !== "opened") {
      return conflict(
        opened.organization,
        opened.outcome === "binding_conflict"
          ? "saved_view_binding_conflict"
          : "main_host_claim_rejected",
      );
    }
    claimed = opened.organization;
  }

  return withPromotion(claimed, promotion.id, {
    ...promotion,
    organizationId,
    status: "detaching",
    rollback,
  });
}

function finishDetach(
  organization: MainWorkbenchOrganizationState,
  action: ActionOf<"promotion/detach-succeed" | "promotion/detach-fail">,
): MainWorkbenchOrganizationState {
  const { promotionId, savedViewId, expectedSourceRevision } = action;
  const promotion = organization.promotionsById[promotionId];
  if (
    !promotion
    || promotion.status !== "detaching"
    || promotion.savedViewId !== savedViewId
    || promotion.source.sourceRevision !== expectedSourceRevision
  ) {
    return organization;
  }
  const { runtimeId, viewInstanceId } = promotion.source;
  const runtime = organization.runtimesById[runtimeId];
  const tab = organization.tabsByViewInstanceId[viewInstanceId];
  if (
    !runtime
    || runtime.viewInstanceId !== viewInstanceId
    || runtime.host.kind !== "main"
    || runtime.host.organizationId !== promotion.organizationId
    || !tab
    || tab.runtimeId !== runtime.id
    || tab.savedViewId !== savedViewId
  ) {
    return organization;
  }
  if (action.type === "promotion/detach-succeed") {
    return clearPromotion(organization, promotion.id);
  }

  const restored = failClaim(
    organization,
    action.organizationId,
    promotionId,
    promotion,
    action.error,
  );
  const tabsByViewInstanceId = { ...restored.tabsByViewInstanceId };
  let tabOrder = restored.tabOrder;
  if (promotion.rollback.tab) {
    tabsByViewInstanceId[viewInstanceId] = cloneTab(promotion.rollback.tab);
  } else {
    delete tabsByViewInstanceId[viewInstanceId];
    tabOrder = tabOrder.filter((id) => id !== viewInstanceId);
  }
  return {
    ...restored,
    activeViewInstanceId: promotion.rollback.activeViewInstanceId,
    tabOrder,
    tabsByViewInstanceId,
  };
}

function updateRuntimeTarget(
  organization: MainWorkbenchOrganizationState,
  { runtimeId, viewInstanceId, target }: TabTarget,
): MainWorkbenchOrganizationState {
  const runtime = organization.runtimesById[runtimeId];
  if (
    !runtime
    || runtime.viewInstanceId !== viewInstanceId
    || target.viewInstanceId !== viewInstanceId
    || runtime.targetKind !== target.kind
  ) {
    return organization;
  }
  return {
    ...organization,
    runtimesById: {
      ...organization.runtimesById,
      [runtimeId]: {
        ...runtime,
        target: cloneTarget(target),
      },
    },
  };
}

function updateTabTarget(
  organization: MainWorkbenchOrganizationState,
  { runtimeId, viewInstanceId, target }: TabTarget,
): MainWorkbenchOrganizationState {
  const tab = organization.tabsByViewInstanceId[viewInstanceId];
  const runtime = organization.runtimesById[runtimeId];
  if (
    !tab
    || tab.runtimeId !== runtimeId
    || tab.target.kind !== target.kind
    || target.viewInstanceId !== viewInstanceId
    || !runtime
    || runtime.viewInstanceId !== viewInstanceId
    || runtime.targetKind !== target.kind
  ) {
    return organization;
  }
  return {
    ...organization,
    tabsByViewInstanceId: {
      ...organization.tabsByViewInstanceId,
      [viewInstanceId]: {
        ...tab,
        target: cloneTarget(target),
      },
    },
  };
}

export function mainWorkbenchReducer(
  state: MainWorkbenchState,
  action: MainWorkbenchAction,
): MainWorkbenchState {
  const update = (transition: OrganizationTransition) =>
    updateOrganization(state, action.organizationId, transition);

  switch (action.type) {
    case "saved-tab/open":
    case "session-tab/create":
      return update((organization) => openTab(
        organization,
        action.organizationId,
        action.tab,
        action.type === "saved-tab/open" ? action.savedViewId : null,
      ).organization);
    case "tab/focus":
      return update((organization) => organization.tabsByViewInstanceId[action.viewInstanceId]
        ? focusTab(organization, action.viewInstanceId)
        : organization);
    case "tab/reorder":
      return update((organization) => reorderTab(organization, action.viewInstanceId, action.toIndex));
    case "tab/bind-saved-view":
    case "tab/unbind-saved-view":
      return update((organization) => updateBinding(organization, action));
    case "tab/close":
      return update((organization) => closeTab(organization, action.organizationId, action.viewInstanceId));
    case "tab/update-target":
      return update((organization) => updateTabTarget(organization, action));
    case "runtime/admit":
      return update((organization) => withRuntime(organization, action.organizationId, action.runtime));
    case "runtime/set-host":
      return update((organization) => setRuntimeHost(
        organization,
        action.organizationId,
        action.runtimeId,
        action.host,
      ));
    case "runtime/update-target":
      return update((organization) => updateRuntimeTarget(organization, action));
    case "promotion/start":
      return update((organization) => startPromotion(organization, action));
    case "promotion/server-commit":
    case "promotion/server-fail":
    case "promotion/timeout":
      return update((organization) => finishPersistence(organization, action));
    case "promotion/claim":
    case "promotion/claim-fail":
      return update((organization) => claimPromotion(organization, action));
    case "promotion/detach-succeed":
    case "promotion/detach-fail":
      return update((organization) => finishDetach(organization, action));
    case "promotion/retry":
    case "promotion/reconcile":
    case "promotion/claim-retry":
      return update((organization) => retryPromotion(organization, action));
    case "promotion/discard":
      return update((organization) => discardPromotion(organization, action));
    case "promotion/cancel-saved-view":
      return update((organization) => cancelSavedViewPromotion(organization, action));
  }
}
