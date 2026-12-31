import { findUserSystemContainerNode } from "@tearleads/app-domain/stores/explorer/ExplorerSystemContainers";
import {
  findUserSystemContainer,
  type UserSystemContainer,
} from "@tearleads/app-domain/stores/systemContainers";
import type {
  ContainerContentsStore,
  ContainerNode,
} from "@tearleads/client-sdk";
import { useCallback, useEffect, useReducer, useRef } from "react";
import {
  initialListingRetryState,
  transitionListingRetry,
} from "./listingRetryMachine";
import {
  ACCOUNT_LISTING_RETRY_MS,
  accountListingRetryDelayMs,
  resolveAccountSystemContainer,
} from "./systemContainerBootstrap";

// Promote device-first (local-only) system containers into remote sync once the
// runtime is authenticated.
//
// Why this exists separately from the main bootstrap run: the provisioning
// controller creates each system slot local-only pre-auth and is deliberately
// keyed so it does NOT re-run on the bare auth transition
// (createSystemBootstrapTargetKey omits isAuthenticated to avoid re-seeding churn
// — folding auth into the key instead sends the controller into a setState loop).
// That leaves a gap: a system container created before login would otherwise stay
// local-only forever and never reach the server, so a peer granted the root never
// sees the owner's Contacts. This pass fills the gap. Once promoted Contacts is
// fully synced, the contacts axis of the bootstrap target key flips and re-runs
// the main pass to upgrade the self contact with its remote identity.
//
// Loop-safety: it only acts on slots still reporting local-only (so it stops once
// a slot converges and retries if a promotion no-ops during the auth handoff),
// guards against duplicate in-flight calls per folder, and sets state only to ask
// the account again, once per pause, after a listing that could not answer — a
// no-op ensureSystemContainer does not mutate the snapshot. It does NOT pass
// skipAdvancedManagedRoot: the create-intent replay keys the child for the managed
// principal exactly like a normal child create, so promotion under an org-managed
// (admins-group) root is correct, not skippable.
interface PromotionScope {
  readonly contactsSystemSlot: UserSystemContainer["systemSlot"] | null;
  readonly currentOrganizationId: string | null | undefined;
  readonly currentRootContainerId: string | null | undefined;
  readonly enabled: boolean;
  readonly isAuthenticated: boolean;
  readonly store: ContainerContentsStore;
}

function isSamePromotionScope(a: PromotionScope, b: PromotionScope): boolean {
  return (
    b.enabled &&
    b.isAuthenticated &&
    b.store === a.store &&
    b.contactsSystemSlot === a.contactsSystemSlot &&
    b.currentOrganizationId === a.currentOrganizationId &&
    b.currentRootContainerId === a.currentRootContainerId
  );
}

// Uploads this device's copy only while the account still has none, and only
// on the current v2 slot. The account's folders are listed first so a local
// pre-enrollment copy adopts an existing remote folder instead of racing a
// redundant create. Two installs that both find the account empty then upload
// the same v2 slot, and the API refuses the second. A first launch made its
// local copy offline on the pre-enrollment slot; the engine moves it to the
// current v2 slot under the same id and with its documents.
async function promoteLocalSystemContainer(input: {
  readonly isScopeCurrent: () => boolean;
  readonly logError: (message: string | Error, cause?: unknown) => void;
  readonly scope: PromotionScope;
  readonly slot: UserSystemContainer["systemSlot"];
  readonly systemContainer: UserSystemContainer;
}): Promise<"settled" | "unknown"> {
  const { scope, slot, systemContainer } = input;
  const resolved = await resolveAccountSystemContainer(
    {
      currentOrganizationId: scope.currentOrganizationId,
      currentRootContainerId: scope.currentRootContainerId,
      logError: input.logError,
      store: scope.store,
      systemContainer,
    },
    input.isScopeCurrent,
  );
  if (resolved === "unknown") return "unknown";
  if (
    resolved?.syncState.status !== "local-only" ||
    resolved.systemSlot !== slot
  ) {
    return "settled";
  }
  await scope.store.ensureSystemContainer(
    systemContainer.systemSlot,
    systemContainer.name,
    { icon: systemContainer.icon, localCopyId: resolved.id },
  );
  // If the scope moved on meanwhile, its own run found this folder in flight
  // and skipped it, so ask again for it.
  return input.isScopeCurrent() ? "settled" : "unknown";
}

interface UsePromoteLocalSystemContainersInput {
  /** The first pause before asking again, which doubles; tests shorten it. */
  readonly accountListingRetryMs?: number | undefined;
  readonly awaitingUserEncryptionKeys?: boolean | undefined;
  readonly currentOrganizationId: string | null | undefined;
  readonly currentRootContainerId: string | null | undefined;
  readonly enabled: boolean;
  readonly isAuthenticated: boolean;
  readonly logError: (message: string | Error, cause?: unknown) => void;
  readonly online?: boolean | undefined;
  readonly snapshotNodes: ReadonlyArray<ContainerNode>;
  readonly snapshotReady: boolean;
  readonly store: ContainerContentsStore;
  readonly systemContainers: ReadonlyArray<UserSystemContainer>;
}

function startPendingSystemContainerPromotions(input: {
  readonly awaitingUserEncryptionKeys: boolean;
  readonly isScopeCurrent: () => boolean;
  readonly logError: (message: string | Error, cause?: unknown) => void;
  readonly online: boolean;
  /** The account answered: the next unanswered ask starts its pauses over. */
  readonly onAccountAnswered: () => void;
  /** The account could not say what it holds; ask again later. */
  readonly onAccountUnknown: () => void;
  /**
   * The folder kinds with a promotion in flight. By kind, not by slot: a
   * promotion can move its copy to another slot, and the snapshot that
   * publishes must not start a second one beside it.
   */
  readonly promotingKinds: Set<UserSystemContainer["kind"]>;
  readonly scope: PromotionScope;
  readonly snapshotNodes: ReadonlyArray<ContainerNode>;
  readonly systemContainers: ReadonlyArray<UserSystemContainer>;
}): void {
  const { scope } = input;
  for (const systemContainer of input.systemContainers) {
    if (
      systemContainer.kind === "contacts" &&
      (input.awaitingUserEncryptionKeys || systemContainer.awaitingEnrolledSlot)
    ) {
      continue;
    }
    const node = findUserSystemContainerNode(
      input.snapshotNodes,
      systemContainer,
      scope.currentOrganizationId,
      scope.currentRootContainerId,
    );
    const slot = node?.systemSlot ?? systemContainer.systemSlot;
    if (
      node?.syncState.status !== "local-only" ||
      input.promotingKinds.has(systemContainer.kind) ||
      !input.online
    ) {
      continue;
    }

    input.promotingKinds.add(systemContainer.kind);
    void promoteLocalSystemContainer({
      isScopeCurrent: input.isScopeCurrent,
      logError: input.logError,
      scope,
      slot,
      systemContainer,
    })
      .then((outcome) => {
        // Also when the scope moved on meanwhile: the effect's run for the new
        // scope found this folder in flight and skipped it, so nothing else
        // would promote it.
        if (outcome === "unknown") input.onAccountUnknown();
        else input.onAccountAnswered();
      })
      .catch((error: unknown) => {
        input.logError(
          "Failed to promote system container to remote sync",
          error,
        );
      })
      .finally(() => {
        input.promotingKinds.delete(systemContainer.kind);
      });
  }
}

/**
 * Runs the listing retry machine: entering its pause starts a timer, and the
 * pause ending takes a turn, which `listingRetry` publishes for the upload
 * check to run again. While `active` is false (signed out, offline or
 * disabled) asking cannot succeed: the machine is inactive, a pending pause
 * is dropped, and an ask that settles meanwhile starts none.
 */
function useListingRetry(
  baseMs: number,
  active: boolean,
): {
  readonly answered: () => void;
  readonly askAgain: () => void;
  readonly listingRetry: number;
} {
  const [state, dispatch] = useReducer(
    transitionListingRetry,
    active,
    initialListingRetryState,
  );
  // Keyed on the state itself: a transition that changes nothing returns the
  // same state, and the pause it is in keeps its timer.
  useEffect(() => {
    if (state.status !== "pausing") return;
    const { pauses: pause } = state;
    const timer = setTimeout(
      () => dispatch({ pause, type: "pause-ended" }),
      accountListingRetryDelayMs(state.unansweredAsks, baseMs),
    );
    return () => clearTimeout(timer);
  }, [baseMs, state]);
  useEffect(() => {
    dispatch({ type: active ? "activated" : "deactivated" });
  }, [active]);
  const askAgain = useCallback(() => dispatch({ type: "unanswered" }), []);
  const answered = useCallback(() => dispatch({ type: "answered" }), []);
  return { answered, askAgain, listingRetry: state.turn };
}

export function usePromoteLocalSystemContainers(
  input: UsePromoteLocalSystemContainersInput,
): void {
  const {
    accountListingRetryMs = ACCOUNT_LISTING_RETRY_MS,
    awaitingUserEncryptionKeys = false,
    enabled,
    currentOrganizationId,
    currentRootContainerId,
    isAuthenticated,
    logError,
    online = true,
    snapshotNodes,
    snapshotReady,
    store,
    systemContainers,
  } = input;
  const promotingKindsRef = useRef<Set<UserSystemContainer["kind"]>>(new Set());
  const mountedRef = useRef(true);
  const { answered, askAgain, listingRetry } = useListingRetry(
    accountListingRetryMs,
    enabled && isAuthenticated && online,
  );
  const contactsSystemSlot =
    findUserSystemContainer(systemContainers, "contacts")?.systemSlot ?? null;
  const currentScope: PromotionScope = {
    contactsSystemSlot,
    currentOrganizationId,
    currentRootContainerId,
    enabled,
    isAuthenticated,
    store,
  };
  const scopeRef = useRef<PromotionScope>(currentScope);
  scopeRef.current = currentScope;
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  // listingRetry is a dependency so that a new value runs this again.
  useEffect(() => {
    if (!enabled || !isAuthenticated || !snapshotReady) return;
    const capturedScope: PromotionScope = {
      contactsSystemSlot,
      currentOrganizationId,
      currentRootContainerId,
      enabled,
      isAuthenticated,
      store,
    };
    startPendingSystemContainerPromotions({
      awaitingUserEncryptionKeys,
      isScopeCurrent: () =>
        mountedRef.current &&
        isSamePromotionScope(capturedScope, scopeRef.current),
      logError,
      online,
      onAccountAnswered: answered,
      onAccountUnknown: askAgain,
      promotingKinds: promotingKindsRef.current,
      scope: capturedScope,
      snapshotNodes,
      systemContainers,
    });
    // Narrow to the two snapshot fields this effect actually reads (ready guard +
    // nodes lookup) rather than the whole snapshot object, so it does not re-run on
    // every unrelated store update.
  }, [
    awaitingUserEncryptionKeys,
    contactsSystemSlot,
    enabled,
    currentOrganizationId,
    currentRootContainerId,
    answered,
    askAgain,
    isAuthenticated,
    listingRetry,
    online,
    snapshotReady,
    snapshotNodes,
    systemContainers,
    store,
    logError,
  ]);
}
