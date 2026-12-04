import {
  deriveOrganizationRosterProfileContainerSystemSlot,
  type OrganizationDirectoryAndGroups,
} from "@tearleads/client-sdk";
import {
  classifyDatabaseFailure,
  retryWhileDatabaseBusy,
} from "@tearleads/client-sdk/sqlite";
import { type RefObject, useCallback, useLayoutEffect, useRef } from "react";
import type { RuntimeSnapshot } from "../../../providers/sdk/TearleadsProvider";
import { useTearleads } from "../../../providers/sdk/TearleadsProvider";
import {
  type OrganizationReadModelDemandScope,
  useOrganizationReadModelDemand,
} from "../../../providers/sdk/useOrganizationReadModelDemand";
import { useTearleadsExternalStoreSnapshot } from "../../../providers/sdk/useTearleadsSubscription";
import { useDeviceFirstContainerContents } from "../../../stores/device-first/DeviceFirstProvider";
import {
  type ExplorerAttributionHydrationDocumentSelection,
  type ExplorerAttributionProfileHydrationRequester,
  type ExplorerAttributionProfileHydrationTarget,
  getExplorerAttributionHydrationDocumentSelection,
  getExplorerAttributionProfileContainerId,
  getExplorerAttributionProjectionKey,
  hydrateExplorerAttributionProfileDocument,
  selectExplorerAttributionHydrationTargetsForDocument,
} from "./explorerAttributionReadModel";
import { useExplorerAttributionUserLabels } from "./useExplorerAttributionUserLabels";

interface AttributionHydrationScope {
  readonly active: boolean;
  readonly authenticated: boolean;
  readonly attributionKey: string;
  readonly containerId: string | null | undefined;
  readonly domainScope: RuntimeSnapshot["state"]["domainScope"];
  readonly organizationId: string | null | undefined;
  readonly syncPrerequisitesReady: boolean;
  readonly userId: string | null | undefined;
}

function scopesMatch(
  left: AttributionHydrationScope,
  right: AttributionHydrationScope,
): boolean {
  return (
    left.active === right.active &&
    left.authenticated === right.authenticated &&
    left.attributionKey === right.attributionKey &&
    left.containerId === right.containerId &&
    left.domainScope === right.domainScope &&
    left.organizationId === right.organizationId &&
    left.syncPrerequisitesReady === right.syncPrerequisitesReady &&
    left.userId === right.userId
  );
}

function selectionLedgerScopesMatch(
  left: AttributionHydrationScope,
  right: AttributionHydrationScope,
): boolean {
  return (
    left.authenticated &&
    right.authenticated &&
    left.domainScope === right.domainScope &&
    left.organizationId === right.organizationId &&
    left.userId === right.userId
  );
}

type TearleadsClient = ReturnType<typeof useTearleads>;
type ContainerStore = ReturnType<
  typeof useDeviceFirstContainerContents
>["containerStore"];

interface ProfileHydrationRequest {
  readonly abortSignal: AbortSignal;
  readonly containerStore: ContainerStore;
  readonly contributorUserIds: ReadonlyArray<string>;
  readonly currentScope: RefObject<AttributionHydrationScope>;
  readonly documentId: string;
  readonly organizationId: string;
  readonly projection: OrganizationDirectoryAndGroups | null | undefined;
  readonly requestScope: AttributionHydrationScope;
  readonly requestedBindingKeys: Set<string>;
  readonly selectionsByDocumentId: Map<
    string,
    ExplorerAttributionHydrationDocumentSelection
  >;
  readonly tearleads: TearleadsClient;
}

const MAX_PROFILE_HYDRATION_ATTEMPTS = 3;
/** How long targets refused behind another tab's transaction wait to rerun. */
const BUSY_PROFILE_HYDRATION_PAUSE_MS = 1_000;

function setTargetReservations(
  targets: ReadonlyArray<ExplorerAttributionProfileHydrationTarget>,
  requestedBindingKeys: Set<string>,
  reserved: boolean,
): void {
  for (const target of targets) {
    if (reserved) {
      requestedBindingKeys.add(target.bindingKey);
    } else {
      requestedBindingKeys.delete(target.bindingKey);
    }
  }
}

function getPendingTargets(
  input: ProfileHydrationRequest,
): ExplorerAttributionProfileHydrationTarget[] {
  if (
    !input.projection ||
    !scopesMatch(input.currentScope.current, input.requestScope)
  ) {
    return [];
  }
  const selection = getExplorerAttributionHydrationDocumentSelection(
    input.selectionsByDocumentId,
    input.documentId,
  );
  const selectedTargets = selectExplorerAttributionHydrationTargetsForDocument({
    contributorUserIds: input.contributorUserIds,
    directoryAndGroups: input.projection,
    excludedBindingKeys: input.requestedBindingKeys,
    selection,
  });
  return selectedTargets.filter(
    (target) => !input.requestedBindingKeys.has(target.bindingKey),
  );
}

/**
 * `busy` is a target the SQLite worker kept refusing behind another tab's
 * transaction. That is not the target's failure, so it spends none of its
 * attempts and gives its reservation back for a later request (#3360).
 */
type TargetHydrationOutcome = "hydrated" | "failed" | "busy";

async function hydrateTargetWithRetries(
  input: ProfileHydrationRequest,
  containerId: string,
  target: ExplorerAttributionProfileHydrationTarget,
): Promise<TargetHydrationOutcome> {
  const isCurrent = () =>
    scopesMatch(input.currentScope.current, input.requestScope);
  for (
    let attempt = 0;
    attempt < MAX_PROFILE_HYDRATION_ATTEMPTS;
    attempt += 1
  ) {
    if (!isCurrent()) {
      return "failed";
    }
    try {
      const completed = await retryWhileDatabaseBusy(
        () =>
          hydrateExplorerAttributionProfileDocument({
            containerId,
            documents: input.tearleads.documents,
            organizationId: input.organizationId,
            signal: input.abortSignal,
            target,
          }),
        { isCurrent },
      );
      if (completed) {
        return "hydrated";
      }
    } catch (error) {
      const message = "Failed to hydrate explorer attribution roster profile";
      // A refusal behind another tab's transaction is retried, not reported.
      if (classifyDatabaseFailure(error) === "busy") {
        input.tearleads.log(`${message}: the database is busy in another tab`);
        return "busy";
      }
      input.tearleads.logError(message, error);
    }
  }
  return "failed";
}

/** The targets to give back, or null when the request was superseded. */
async function hydratePendingTargets(
  input: ProfileHydrationRequest,
  targets: ReadonlyArray<ExplorerAttributionProfileHydrationTarget>,
): Promise<ReadonlyArray<ExplorerAttributionProfileHydrationTarget> | null> {
  const systemSlot = await deriveOrganizationRosterProfileContainerSystemSlot({
    organizationId: input.organizationId,
  });
  if (!scopesMatch(input.currentScope.current, input.requestScope)) {
    return null;
  }
  const containerId = getExplorerAttributionProfileContainerId({
    nodes: input.containerStore.getSnapshot().nodes,
    organizationId: input.organizationId,
    systemSlot,
  });
  if (
    !containerId ||
    !scopesMatch(input.currentScope.current, input.requestScope)
  ) {
    return null;
  }
  const results = await Promise.all(
    targets.map((target) =>
      hydrateTargetWithRetries(input, containerId, target),
    ),
  );
  return targets.filter((_target, index) => results[index] === "busy");
}

function resumeAfterBusyPause(input: ProfileHydrationRequest): void {
  const pause = setTimeout(() => {
    input.abortSignal.removeEventListener("abort", cancel);
    if (scopesMatch(input.currentScope.current, input.requestScope)) {
      void requestExplorerAttributionProfileHydration(input);
    }
  }, BUSY_PROFILE_HYDRATION_PAUSE_MS);
  const cancel = () => clearTimeout(pause);
  input.abortSignal.addEventListener("abort", cancel, { once: true });
}

async function requestExplorerAttributionProfileHydration(
  input: ProfileHydrationRequest,
): Promise<void> {
  let targets: ExplorerAttributionProfileHydrationTarget[] = [];
  try {
    targets = getPendingTargets(input);
    if (targets.length === 0) {
      return;
    }
    setTargetReservations(targets, input.requestedBindingKeys, true);
    const busyTargets = await hydratePendingTargets(input, targets);
    setTargetReservations(
      busyTargets ?? targets,
      input.requestedBindingKeys,
      false,
    );
    // Nothing this request watches changes when that transaction ends, so
    // the request runs again after a pause until its scope moves on.
    if (busyTargets?.length) resumeAfterBusyPause(input);
  } catch (error) {
    input.tearleads.logError(
      "Failed to hydrate explorer attribution roster profiles",
      error,
    );
  }
}

function getAttributionHydrationScope(input: {
  readonly appData: RuntimeSnapshot;
  readonly containerStoreReady: boolean;
  readonly enabled: boolean;
  readonly projection?: OrganizationDirectoryAndGroups | null | undefined;
  readonly revision: number;
}): AttributionHydrationScope {
  const organizationId = input.appData.auth.organizationId;
  const directory = input.projection?.directory;
  const syncPrerequisitesReady =
    input.appData.state.online &&
    Boolean(
      input.appData.crypto.encapsulationKeyPair ||
        input.appData.crypto.userEncryptionSecretKeys?.length,
    ) &&
    Boolean(input.appData.crypto.signingFingerprint) &&
    Boolean(
      input.appData.crypto.signingKeyPair ??
        input.appData.crypto.artifactSigner?.publicKey,
    );
  return {
    active:
      input.enabled &&
      input.appData.auth.isAuthenticated &&
      input.appData.infra.dbStatus === "ready" &&
      input.containerStoreReady &&
      input.revision > 0 &&
      syncPrerequisitesReady &&
      Boolean(input.appData.state.containerId) &&
      directory?.organizationId === organizationId &&
      directory.currentUser.isOrgAdmin,
    authenticated: input.appData.auth.isAuthenticated,
    attributionKey: getExplorerAttributionProjectionKey({
      projection: input.projection,
      revision: input.revision,
    }),
    containerId: input.appData.state.containerId,
    domainScope: input.appData.state.domainScope,
    organizationId,
    syncPrerequisitesReady,
    userId: input.appData.auth.userId,
  };
}

function useCommittedAttributionHydrationScope(
  currentScope: AttributionHydrationScope,
  abortControllerRef: RefObject<AbortController>,
  requestedBindingKeysRef: RefObject<Set<string>>,
  selectionsByDocumentIdRef: RefObject<
    Map<string, ExplorerAttributionHydrationDocumentSelection>
  >,
): RefObject<AttributionHydrationScope> {
  const {
    active,
    authenticated,
    attributionKey,
    containerId,
    domainScope,
    organizationId,
    syncPrerequisitesReady,
    userId,
  } = currentScope;
  const scopeRef = useRef<AttributionHydrationScope>(currentScope);
  useLayoutEffect(() => {
    const nextScope = {
      active,
      authenticated,
      attributionKey,
      containerId,
      domainScope,
      organizationId,
      syncPrerequisitesReady,
      userId,
    };
    if (!scopesMatch(scopeRef.current, nextScope)) {
      abortControllerRef.current.abort();
      abortControllerRef.current = new AbortController();
      requestedBindingKeysRef.current = new Set();
      if (!selectionLedgerScopesMatch(scopeRef.current, nextScope)) {
        selectionsByDocumentIdRef.current = new Map();
      }
    }
    scopeRef.current = nextScope;
    return () => {
      if (scopesMatch(scopeRef.current, nextScope)) {
        abortControllerRef.current.abort();
        scopeRef.current = { ...nextScope, active: false };
      }
    };
  }, [
    abortControllerRef,
    active,
    authenticated,
    attributionKey,
    containerId,
    domainScope,
    organizationId,
    requestedBindingKeysRef,
    selectionsByDocumentIdRef,
    syncPrerequisitesReady,
    userId,
  ]);
  return scopeRef;
}

interface ExplorerAttributionProfileHydrationInput {
  readonly appData: RuntimeSnapshot;
  readonly enabled: boolean;
  readonly readModelProjection?:
    | OrganizationDirectoryAndGroups
    | null
    | undefined;
  readonly readModelRevision?: number | undefined;
}

export function useExplorerAttributionProfileHydration(
  input: ExplorerAttributionProfileHydrationInput,
): ExplorerAttributionProfileHydrationRequester {
  const tearleads = useTearleads();
  const { containerStore } = useDeviceFirstContainerContents();
  const containerSnapshot = useTearleadsExternalStoreSnapshot(containerStore);
  const requestedBindingKeysRef = useRef(new Set<string>());
  const abortControllerRef = useRef(new AbortController());
  const selectionsByDocumentIdRef = useRef(
    new Map<string, ExplorerAttributionHydrationDocumentSelection>(),
  );
  const currentScope = getAttributionHydrationScope({
    appData: input.appData,
    containerStoreReady: containerSnapshot.ready,
    enabled: input.enabled,
    projection: input.readModelProjection,
    revision: input.readModelRevision ?? 0,
  });
  const {
    active,
    authenticated,
    attributionKey,
    containerId,
    domainScope,
    organizationId,
    syncPrerequisitesReady,
    userId,
  } = currentScope;
  const scopeRef = useCommittedAttributionHydrationScope(
    currentScope,
    abortControllerRef,
    requestedBindingKeysRef,
    selectionsByDocumentIdRef,
  );

  return useCallback(
    ({ contributorUserIds, documentId }) => {
      if (
        !active ||
        !containerSnapshot.ready ||
        !containerId ||
        !organizationId ||
        documentId.length === 0 ||
        contributorUserIds.length === 0
      ) {
        return;
      }
      void requestExplorerAttributionProfileHydration({
        abortSignal: abortControllerRef.current.signal,
        containerStore,
        contributorUserIds,
        currentScope: scopeRef,
        documentId,
        organizationId,
        projection: input.readModelProjection,
        requestScope: {
          active,
          authenticated,
          attributionKey,
          containerId,
          domainScope,
          organizationId,
          syncPrerequisitesReady,
          userId,
        },
        requestedBindingKeys: requestedBindingKeysRef.current,
        selectionsByDocumentId: selectionsByDocumentIdRef.current,
        tearleads,
      });
    },
    [
      containerStore,
      containerSnapshot,
      active,
      authenticated,
      attributionKey,
      containerId,
      domainScope,
      input.readModelProjection,
      organizationId,
      syncPrerequisitesReady,
      tearleads,
      userId,
    ],
  );
}

export function useExplorerOrganizationPresentation(input: {
  readonly appData: RuntimeSnapshot;
  readonly view: string;
}): {
  readonly projection: OrganizationDirectoryAndGroups | null;
  readonly requestAttributionProfileHydration: ExplorerAttributionProfileHydrationRequester;
  readonly resolveAttributionUserLabel: ReturnType<
    typeof useExplorerAttributionUserLabels
  >;
  readonly revision: number;
  readonly scope: OrganizationReadModelDemandScope | null;
} {
  // Roster profile names label writers in document info and history, and
  // share recipients and user grants in container info.
  const labelsPeople =
    input.view === "container-info" ||
    input.view === "document-info" ||
    input.view === "document-history";
  const demand = useOrganizationReadModelDemand({
    appData: input.appData,
    enabled: labelsPeople,
  });
  const resolveAttributionUserLabel = useExplorerAttributionUserLabels({
    appData: input.appData,
    enabled: labelsPeople,
    readModelProjection: demand.projection,
    readModelRevision: demand.revision,
  });
  const requestAttributionProfileHydration =
    useExplorerAttributionProfileHydration({
      appData: input.appData,
      enabled: input.view === "document-info",
      readModelProjection: demand.projection,
      readModelRevision: demand.revision,
    });
  return {
    ...demand,
    requestAttributionProfileHydration,
    resolveAttributionUserLabel,
  };
}
