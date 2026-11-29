import type { ContainerContentsPersistence } from "../../../workflows/container-contents/containerPersistence";
import {
  primeDocumentsForContainerSubtree,
  primeDocumentsForLoadedRoots,
} from "../../../workflows/container-contents/documentPriming";
import type {
  ContainerDocumentPrimeHost,
  ContainerDocumentPrimeStore,
} from "../../../workflows/container-contents/documentQueries/types";
import type { StaleRootRecoveryStatus } from "../../../workflows/container-contents/recovery/staleRootRecovery";
import { recoverStaleSessionRoot } from "../../../workflows/container-contents/recovery/staleRootRecovery";
import {
  type ContainerState,
  checkLocalRootReconciliationTargetSync,
} from "../../../workflows/container-contents/remoteHydration";
import {
  type ContainerContentsStoreWorkflowRuntime,
  createContainerContentsDocumentsRuntime,
} from "../../../workflows/container-contents/runtime";
import { isDatabaseUnavailableError } from "../../../workflows/container-contents/syncLane";
import { openDocumentStore } from "../../documents";
import { getContainerContentsStoreLogLabel } from "../logLabel";

type PrimeDocumentRuntime = ReturnType<
  typeof createContainerContentsDocumentsRuntime
>;

interface DocumentRecoveryStoreState {
  readonly containersById: Map<string, ContainerState>;
  documentStoresNeedPriming: boolean;
  readonly logLabel?: string | undefined;
  readonly persistence: ContainerContentsPersistence;
  readonly rootLaneHydrated: boolean;
  readonly runtime: ContainerContentsStoreWorkflowRuntime;
}

interface StaleRootRecoveryLogState {
  readonly message: string;
  readonly occurrenceCount: number;
}

const staleRootRecoveryLogState = new WeakMap<
  DocumentRecoveryStoreState,
  StaleRootRecoveryLogState
>();
const rejectedAdoptionRuntime = new WeakMap<
  DocumentRecoveryStoreState,
  ContainerContentsStoreWorkflowRuntime
>();

function createPrimeHost(
  runtime: ContainerContentsStoreWorkflowRuntime,
): ContainerDocumentPrimeHost<PrimeDocumentRuntime> {
  return {
    documentWorkflowRuntime: (containerId) =>
      createContainerContentsDocumentsRuntime(runtime, containerId),
    openDocumentStore: ({
      documentId,
      localId,
      runtime,
    }): ContainerDocumentPrimeStore =>
      openDocumentStore(
        runtime.state.domainScope,
        localId,
        runtime,
        documentId,
      ),
  };
}

export async function primeStoreDocumentSubtree(
  state: DocumentRecoveryStoreState,
  rootContainerId: string,
  isCurrent: () => boolean = () => true,
): Promise<void> {
  if (!isCurrent()) return;
  const runtime = state.runtime;
  await primeDocumentsForContainerSubtree({
    containersById: state.containersById,
    host: createPrimeHost(runtime),
    isCurrent,
    rootContainerId,
    runtime,
  });
}

export async function primeStoreDocuments(
  state: DocumentRecoveryStoreState,
  isCurrent: () => boolean = () => true,
): Promise<void> {
  if (!isCurrent()) return;
  const runtime = state.runtime;
  // Consume the current signal before scanning. A topology/root reconciliation
  // that lands during an awaited query can then re-arm the next pass without
  // this pass erasing that newer signal when it completes.
  state.documentStoresNeedPriming = false;
  try {
    const result = await primeDocumentsForLoadedRoots({
      containersById: state.containersById,
      host: createPrimeHost(runtime),
      isCurrent,
      organizationId: runtime.auth?.organizationId ?? null,
      runtime,
    });
    if (!isCurrent()) {
      state.documentStoresNeedPriming = true;
      return;
    }
    runtime.util.log(
      `${getContainerContentsStoreLogLabel(state)}: document priming candidates=${result.candidateCount} roots=${result.rootCount} primed=${result.primedCount} orphaned=${result.orphanPrimedCount} unroutable=${result.unroutableCount}`,
    );
  } catch (error) {
    if (!isCurrent()) {
      state.documentStoresNeedPriming = true;
      return;
    }
    state.documentStoresNeedPriming = true;
    throw error;
  }
}

/** Logs a recovery outcome on its first and each power-of-two repeat. */
function logStaleRootRecoveryResult(
  state: DocumentRecoveryStoreState,
  runtime: DocumentRecoveryStoreState["runtime"],
  result: Awaited<ReturnType<typeof recoverStaleSessionRoot>>,
): void {
  const message = `${getContainerContentsStoreLogLabel(state)}: stale root recovery status=${result.status} candidates=${result.candidateCount}`;
  const previousLogState = staleRootRecoveryLogState.get(state);
  const occurrenceCount =
    previousLogState?.message === message
      ? previousLogState.occurrenceCount + 1
      : 1;
  staleRootRecoveryLogState.set(state, { message, occurrenceCount });
  if (result.status === "not-needed") {
    return;
  }
  if (occurrenceCount === 1) {
    runtime.util.log(message);
  } else if ((occurrenceCount & (occurrenceCount - 1)) === 0) {
    runtime.util.log(`${message} occurrences=${occurrenceCount}`);
  }
}

function handleStaleRootRecoveryError(input: {
  readonly error: unknown;
  readonly runtime: DocumentRecoveryStoreState["runtime"];
  readonly state: DocumentRecoveryStoreState;
}): StaleRootRecoveryStatus {
  const { error, runtime, state } = input;
  const message = `${getContainerContentsStoreLogLabel(state)}: stale root recovery failed`;
  if (state.runtime.util.logError) {
    state.runtime.util.logError(message, error);
  } else {
    state.runtime.util.log(message);
  }
  const rootId = runtime.auth.rootContainerId;
  const targetRoot = rootId ? state.containersById.get(rootId) : undefined;
  if (
    targetRoot &&
    checkLocalRootReconciliationTargetSync({
      remoteRootState: targetRoot,
      state,
    }) === "rejected"
  ) {
    rejectedAdoptionRuntime.set(state, runtime);
    return "unverified-target";
  }
  return "not-needed";
}

export async function recoverStoreStaleRoot(
  state: DocumentRecoveryStoreState,
  isCurrent: () => boolean = () => true,
): Promise<StaleRootRecoveryStatus> {
  if (!isCurrent()) {
    return "context-changed";
  }
  const runtime = state.runtime;
  if (rejectedAdoptionRuntime.get(state) === runtime) {
    return "not-needed";
  }

  let result: Awaited<ReturnType<typeof recoverStaleSessionRoot>>;
  try {
    result = await recoverStaleSessionRoot({ ...state, runtime }, isCurrent);
  } catch (error) {
    if (!isCurrent()) {
      return "context-changed";
    }
    if (isDatabaseUnavailableError(error)) {
      throw error;
    }
    return handleStaleRootRecoveryError({ error, runtime, state });
  }
  if (!isCurrent()) {
    return "context-changed";
  }
  logStaleRootRecoveryResult(state, runtime, result);
  if (
    result.status === "context-changed" ||
    result.status === "unverified-target"
  ) {
    rejectedAdoptionRuntime.set(state, runtime);
  } else {
    rejectedAdoptionRuntime.delete(state);
  }
  if (result.reassigned) {
    state.documentStoresNeedPriming = true;
  }
  return result.status;
}
