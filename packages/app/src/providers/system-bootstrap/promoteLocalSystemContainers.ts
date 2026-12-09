import { findUserSystemContainerNode } from "@tearleads/app-domain/stores/explorer/ExplorerSystemContainers";
import type { UserSystemContainer } from "@tearleads/app-domain/stores/systemContainers";
import type {
  ContainerContentsStore,
  ContainerNode,
} from "@tearleads/client-sdk";
import { useEffect, useRef } from "react";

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
// guards against duplicate in-flight calls per slot, and never calls setState — a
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

// Verify against the remote root lane before promoting an offline local-only
// legacy slot: an existing account may already hold a synced container on the
// current slot, which a promoted legacy container would otherwise shadow.
async function canPromoteLegacyLocalSystemContainer(input: {
  readonly allowLegacyPersonalContacts?: boolean | undefined;
  readonly isScopeCurrent: () => boolean;
  readonly scope: PromotionScope;
  readonly slot: UserSystemContainer["systemSlot"];
  readonly systemContainer: UserSystemContainer;
}): Promise<boolean> {
  const { scope, slot, systemContainer } = input;
  const listed = await scope.store.refreshRootLane({
    includeActiveRootChildLane: true,
  });
  if (!listed || !input.isScopeCurrent()) {
    return false;
  }
  const refreshed = findUserSystemContainerNode(
    scope.store.getSnapshot().nodes,
    systemContainer,
    scope.currentOrganizationId,
    scope.currentRootContainerId,
    { allowLegacyPersonalContacts: input.allowLegacyPersonalContacts },
  );
  return (
    refreshed?.syncState.status === "local-only" &&
    refreshed.systemSlot === slot
  );
}

async function promoteLocalSystemContainer(input: {
  readonly allowLegacyPersonalContacts?: boolean | undefined;
  readonly isScopeCurrent: () => boolean;
  readonly scope: PromotionScope;
  readonly slot: UserSystemContainer["systemSlot"];
  readonly systemContainer: UserSystemContainer;
}): Promise<void> {
  if (
    input.slot !== input.systemContainer.systemSlot &&
    !(await canPromoteLegacyLocalSystemContainer(input))
  ) {
    return;
  }
  await input.scope.store.ensureSystemContainer(
    input.slot,
    input.systemContainer.name,
    { icon: input.systemContainer.icon },
  );
}

interface UsePromoteLocalSystemContainersInput {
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
    const isLegacySlot = slot !== systemContainer.systemSlot;
    if (
      node?.syncState.status !== "local-only" ||
      input.promotingSystemSlots.has(slot) ||
      (isLegacySlot && !input.online)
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

export function usePromoteLocalSystemContainers(
  input: UsePromoteLocalSystemContainersInput,
): void {
  const {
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
    isAuthenticated,
    online,
    snapshotReady,
    snapshotNodes,
    systemContainers,
    store,
    logError,
  ]);
}
