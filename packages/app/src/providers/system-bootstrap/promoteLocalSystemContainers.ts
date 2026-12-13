import { findUserSystemContainerNode } from "@tearleads/app-domain/stores/explorer/ExplorerSystemContainers";
import type { UserSystemContainer } from "@tearleads/app-domain/stores/systemContainers";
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
    b.currentOrganizationId === a.currentOrganizationId &&
    b.currentRootContainerId === a.currentRootContainerId
  );
}

/**
 * Puts this device's copy on the one slot an install uploads, the current
 * one, and says whether a copy is there to upload. A first launch made its
 * copy on the earlier slot, the only one it could derive; uploaded there, it
 * would sit beside the folder another install uploads on the current slot,
 * and the API, which keeps one folder per slot, would accept both. The copy
 * keeps its id and its documents, so nothing that shows it changes.
 *
 * The copy stays where it is when its create is already queued, or when the
 * device also holds a copy on the current slot, which is then the one to
 * upload (the other drains into it once it is the account's).
 */
async function moveLocalCopyToUploadSlot(input: {
  readonly localCopy: ContainerNode;
  readonly store: ContainerContentsStore;
  readonly uploadSlot: UserSystemContainer["systemSlot"];
}): Promise<boolean> {
  const { localCopy, store, uploadSlot } = input;
  if (localCopy.systemSlot === uploadSlot) return true;
  const moved = await store.reslotLocalSystemContainer(
    localCopy.id,
    uploadSlot,
  );
  // A move that folded the copy into a folder a listing brought meanwhile
  // leaves nothing to upload.
  if (moved) return moved.syncState.status === "local-only";
  return store
    .getSnapshot()
    .nodes.some(
      (node) =>
        node.systemSlot === uploadSlot &&
        node.parentId === localCopy.parentId &&
        node.syncState.status === "local-only",
    );
}

// Uploads this device's copy only while the account still has none, and only
// on the current slot. The account's folders are listed first: a fresh install
// holds only the root, and the account's folder may sit on a slot this install
// derives differently (an earlier-version slot, or the current one beside a
// local earlier-version copy), so a copy uploaded unchecked becomes a second
// folder. Two installs that both find the account empty then upload the same
// slot, and the API refuses the second.
async function promoteLocalSystemContainer(input: {
  readonly allowLegacyPersonalContacts?: boolean | undefined;
  readonly isScopeCurrent: () => boolean;
  readonly logError: (message: string | Error, cause?: unknown) => void;
  readonly scope: PromotionScope;
  readonly slot: UserSystemContainer["systemSlot"];
  readonly systemContainer: UserSystemContainer;
}): Promise<"settled" | "unknown"> {
  const { scope, slot, systemContainer } = input;
  const resolved = await resolveAccountSystemContainer(
    {
      allowLegacyPersonalContacts: input.allowLegacyPersonalContacts === true,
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
  const uploadSlot = systemContainer.systemSlot;
  const hasCopyToUpload = await moveLocalCopyToUploadSlot({
    localCopy: resolved,
    store: scope.store,
    uploadSlot,
  });
  // The scope moved on during the move: its own run found this folder in
  // flight and skipped it, so ask again for it.
  if (!input.isScopeCurrent()) return "unknown";
  if (!hasCopyToUpload) return "settled";
  await scope.store.ensureSystemContainer(uploadSlot, systemContainer.name, {
    icon: systemContainer.icon,
  });
  return "settled";
}

interface UsePromoteLocalSystemContainersInput {
  /** The first pause before asking again, which doubles; tests shorten it. */
  readonly accountListingRetryMs?: number | undefined;
  readonly allowLegacyPersonalContacts?: boolean | undefined;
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
  readonly allowLegacyPersonalContacts?: boolean | undefined;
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
      input.awaitingUserEncryptionKeys
    ) {
      continue;
    }
    const node = findUserSystemContainerNode(
      input.snapshotNodes,
      systemContainer,
      scope.currentOrganizationId,
      scope.currentRootContainerId,
      { allowLegacyPersonalContacts: input.allowLegacyPersonalContacts },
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
      allowLegacyPersonalContacts: input.allowLegacyPersonalContacts,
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
    allowLegacyPersonalContacts,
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
  const scopeRef = useRef<PromotionScope>({
    currentOrganizationId,
    currentRootContainerId,
    enabled,
    isAuthenticated,
    store,
  });
  scopeRef.current = {
    currentOrganizationId,
    currentRootContainerId,
    enabled,
    isAuthenticated,
    store,
  };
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
      currentOrganizationId,
      currentRootContainerId,
      enabled,
      isAuthenticated,
      store,
    };
    startPendingSystemContainerPromotions({
      allowLegacyPersonalContacts,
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
    allowLegacyPersonalContacts,
    awaitingUserEncryptionKeys,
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
