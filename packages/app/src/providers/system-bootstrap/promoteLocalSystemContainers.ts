import { findUserSystemContainerNode } from "@tearleads/app-domain/stores/explorer/ExplorerSystemContainers";
import type { UserSystemContainer } from "@tearleads/app-domain/stores/systemContainers";
import type {
  ContainerContentsStore,
  ContainerNode,
} from "@tearleads/client-sdk";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  ACCOUNT_LISTING_RETRY_MS,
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
// guards against duplicate in-flight calls per slot, and sets state only to ask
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

// Uploads this device's copy only while the account still has none. The
// account's folders are listed first: a fresh install holds only the root, and
// the account's folder may sit on a slot this install derives differently
// (an earlier-version slot, or the current one beside a local earlier-version
// copy), so a copy uploaded unchecked becomes a second folder.
async function promoteLocalSystemContainer(input: {
  readonly allowLegacyPersonalContacts?: boolean | undefined;
  readonly isScopeCurrent: () => boolean;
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
  await scope.store.ensureSystemContainer(slot, systemContainer.name, {
    icon: systemContainer.icon,
  });
  return "settled";
}

interface UsePromoteLocalSystemContainersInput {
  /** The pause before asking again; tests shorten it. */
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
  /** The account could not say what it holds; ask again later. */
  readonly onAccountUnknown: () => void;
  readonly promotingSystemSlots: Set<string>;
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
      input.promotingSystemSlots.has(slot) ||
      !input.online
    ) {
      continue;
    }

    input.promotingSystemSlots.add(slot);
    void promoteLocalSystemContainer({
      allowLegacyPersonalContacts: input.allowLegacyPersonalContacts,
      isScopeCurrent: input.isScopeCurrent,
      scope,
      slot,
      systemContainer,
    })
      .then((outcome) => {
        // Also when the scope moved on meanwhile: the effect's run for the new
        // scope found this slot in flight and skipped it, so nothing else
        // would promote it.
        if (outcome === "unknown") input.onAccountUnknown();
      })
      .catch((error: unknown) => {
        input.logError(
          "Failed to promote system container to remote sync",
          error,
        );
      })
      .finally(() => {
        input.promotingSystemSlots.delete(slot);
      });
  }
}

/**
 * A counter that `askAgain` bumps once, after `delayMs`, however often it
 * is called meanwhile. The tree does not change when a listing cannot answer,
 * so the pause is what brings the next attempt.
 */
function useListingRetry(delayMs: number): {
  readonly askAgain: () => void;
  readonly listingRetry: number;
} {
  const [listingRetry, setListingRetry] = useState(0);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(
    () => () => {
      if (timerRef.current) clearTimeout(timerRef.current);
      timerRef.current = null;
    },
    [],
  );
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const askAgain = useCallback(() => {
    if (timerRef.current || !mountedRef.current) return;
    timerRef.current = setTimeout(() => {
      timerRef.current = null;
      setListingRetry((count) => count + 1);
    }, delayMs);
  }, [delayMs]);
  return { askAgain, listingRetry };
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
  const promotingSystemSlotsRef = useRef<Set<string>>(new Set());
  const mountedRef = useRef(true);
  const { askAgain, listingRetry } = useListingRetry(accountListingRetryMs);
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
      onAccountUnknown: askAgain,
      promotingSystemSlots: promotingSystemSlotsRef.current,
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
