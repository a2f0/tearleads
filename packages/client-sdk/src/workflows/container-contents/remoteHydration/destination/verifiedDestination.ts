import {
  type AccessManifestCheckpoint,
  KeyingVerificationError,
  type VerifiedContainerAccessManifest,
} from "@tearleads/crypto";
import {
  verifiedContainerCreateManifest,
  verifyContainerDestinationProjection,
  verifyContainerWriterProjection,
} from "../../../../data/keyingProjectionVerification";
import {
  type HeldContainerBinding,
  listingRepeatsHeldOrdinaryBinding,
} from "../../../../data/persistence/container-contents/containerBinding";
import { openPrincipalPolicyBundleReader } from "../../../../data/persistence/principalPolicy/principalPolicyBundleRepository";
import {
  isKeyingVerificationError,
  runWithSecurityIncidentReporting,
} from "../../../../data/shared/securityIncidents";
import type { PrincipalPolicyOperation } from "../../../principals/principalPolicyService";
import type { RemoteContainer, RemoteContainerHydrationState } from "../types";
import type { PrefetchedDestinationProjection } from "./destinationPrefetch";
import {
  assertVerifiedSessionRootRole,
  cachedDestinationRole,
  captureSessionRoleResetEpoch,
  type DestinationRole,
  needsDurableSessionRolePersist,
  persistVerifiedSessionRole,
  rememberDestinationRole,
} from "./destinationRoleCache";
import { resolveWithMetadataRootReload } from "./destinationRootReload";
import { assertSystemDestinationTopology } from "./destinationSystemTopology";
import { assertPermittedDestinationBinding } from "./replacementBinding";

/** The identity a role is verified and cached under. */
type DestinationIdentity = Pick<RemoteContainer, "id" | "organizationId">;

async function destinationRoleFromPath(input: {
  listed: DestinationIdentity;
  path: readonly VerifiedContainerAccessManifest[];
  verifiedByHash: ReadonlyMap<string, VerifiedContainerAccessManifest>;
}): Promise<{ role: DestinationRole; parentId: string | null }> {
  const { listed, path } = input;
  const head = path.at(-1);
  if (
    !head ||
    head.state.containerId !== listed.id ||
    head.state.organizationId !== listed.organizationId
  ) {
    throw new KeyingVerificationError(
      "object_mismatch",
      "container destination manifest has the wrong identity",
    );
  }
  const root = path[0];
  if (!root) throw new Error("Destination root is unavailable");
  await assertSystemDestinationTopology({
    organizationId: listed.organizationId,
    systemSlot: head.state.systemSlot,
    pathLength: path.length,
    rootSystemSlot: root.state.systemSlot,
  });
  // The head may be a later grant signed by any admin; only the epoch-1
  // create names the creator, and roots are always created by the org owner.
  const created = verifiedContainerCreateManifest({
    head,
    label: "Container destination",
    verifiedByHash: input.verifiedByHash,
  });
  const rootCreated = verifiedContainerCreateManifest({
    head: root,
    label: "Destination root",
    verifiedByHash: input.verifiedByHash,
  });
  return {
    parentId: head.state.parentContainerId,
    role: {
      createSignerUserId: created.event.event.signerUserId,
      rootContainerId: rootCreated.state.containerId,
      rootCreateManifestHash: rootCreated.manifestHash,
      rootCreateSignerUserId: rootCreated.event.event.signerUserId,
      rootMetadataDocumentId: rootCreated.state.metadataDocumentId,
      metadataDocumentId: head.state.metadataDocumentId,
      ...(head.state.parentContainerId === null ||
      head.state.systemSlot !== null
        ? { parentId: head.state.parentContainerId }
        : {}),
      systemSlot: head.state.systemSlot,
    },
  };
}

function assertAcknowledgedRootSigner(input: {
  listed: DestinationIdentity;
  role: DestinationRole;
  runtime: RemoteContainerHydrationState["runtime"];
}): void {
  const { listed, role, runtime } = input;
  if (role.parentId !== null || listed.id !== runtime.auth.rootContainerId) {
    return;
  }
  assertVerifiedSessionRootRole(role, runtime.auth.userId);
}

/**
 * Authenticate destination roles before admitting a binding or advancing any
 * placement pin. Shared rehomes additionally require signed replacement evidence.
 */
function assertDestinationProjectionIdentity(
  projection: { readonly containerId: string; readonly organizationId: string },
  listed: DestinationIdentity,
): void {
  if (
    projection.containerId !== listed.id ||
    projection.organizationId !== listed.organizationId
  ) {
    throw new KeyingVerificationError(
      "object_mismatch",
      "container destination projection has the wrong identity",
    );
  }
}

function primeAuthenticatedMetadataProjection(
  runtime: RemoteContainerHydrationState["runtime"],
  prefetched: PrefetchedDestinationProjection | undefined,
  role: DestinationRole,
): void {
  const prefetchedMetadata = prefetched?.metadataDocument;
  if (
    prefetchedMetadata?.documentId === role.metadataDocumentId &&
    prefetched?.isMetadataCurrent?.() !== false
  ) {
    runtime.apiClient.primeDocumentWriterProjection?.(
      role.metadataDocumentId,
      prefetchedMetadata,
    );
  }
}

function resolveDestinationProjection(input: {
  readonly isCurrent: (() => boolean) | undefined;
  readonly listedId: string;
  readonly prefetched: PrefetchedDestinationProjection | undefined;
  readonly runtime: RemoteContainerHydrationState["runtime"];
}) {
  if (input.prefetched && input.prefetched.isContainerCurrent?.() !== false) {
    return Promise.resolve(input.prefetched.projection);
  }
  return input.runtime.apiClient.getContainerWriterProjection(input.listedId, {
    stillCurrent: input.isCurrent,
  });
}

async function verifyDestinationRole(input: {
  heldBinding: HeldContainerBinding | null;
  policyOperation?: PrincipalPolicyOperation | undefined;
  prefetched: PrefetchedDestinationProjection | undefined;
  verifyCurrentPlacement: boolean;
  onVerifiedCheckpoint:
    | ((checkpoint: AccessManifestCheckpoint) => void)
    | undefined;
  isCurrent?: (() => boolean) | undefined;
  listed: DestinationIdentity;
  runtime: RemoteContainerHydrationState["runtime"];
}): Promise<{ role: DestinationRole; parentId: string | null } | null> {
  const { isCurrent, listed, runtime } = input;
  const projection = await resolveDestinationProjection({
    isCurrent,
    listedId: listed.id,
    prefetched: input.prefetched,
    runtime,
  });
  if (!projection || isCurrent?.() === false) return null;
  assertDestinationProjectionIdentity(projection, listed);
  const verificationInput = {
    execSql: runtime.infra.execSql,
    openPrincipalPolicyBundleReader,
    projection,
    resolveUserKey: runtime.resolveTrustedUserIdentity,
    stillCurrent: isCurrent,
    warmReferencedPrincipalPolicies: runtime.principalPolicies.createWarmer({
      operation: input.policyOperation,
      preferLocalCurrent: true,
    }),
  };
  const { path, verifiedByHash } =
    await verifyContainerDestinationProjection(verificationInput);
  if (isCurrent?.() === false) return null;
  const destination = await destinationRoleFromPath({
    listed,
    path,
    verifiedByHash,
  });
  const { role } = destination;
  // Refuse a rebinding before group checks or placement pins run for it.
  await assertPermittedDestinationBinding({
    stillCurrent: isCurrent,
    heldBinding: input.heldBinding,
    listed,
    role,
    runtime,
  });
  if (isCurrent?.() === false) return null;
  if (role.parentId === null && role.systemSlot !== null) {
    const head = path.at(-1);
    if (!head) throw new Error("Metadata root manifest is unavailable");
    await runtime.organizations.verifyGroupMetadataAuthority({
      runtime,
      organizationId: listed.organizationId,
      organizationReference: projection.policyEvidence.organization?.head,
      state: head.state,
      stillCurrent: isCurrent ?? (() => true),
    });
  }
  if (isCurrent?.() === false) return null;
  if (input.verifyCurrentPlacement) {
    // Check the immutable role before allowing current placement to advance pins.
    assertAcknowledgedRootSigner({ listed, role, runtime });
    const currentPath = await verifyContainerWriterProjection({
      ...verificationInput,
      stillCurrent: isCurrent,
    });
    const currentHead = currentPath.at(-1);
    if (!currentHead)
      throw new Error("Recovery placement manifest is unavailable");
    input.onVerifiedCheckpoint?.(currentHead.checkpoint);
  }
  if (isCurrent?.() === false) return null;
  primeAuthenticatedMetadataProjection(runtime, input.prefetched, role);
  return destination;
}

type VerifyRemoteContainerDestinationInput = {
  heldBinding: HeldContainerBinding | null;
  /** The held folder was re-homed away from the listed organization. */
  supersededListing?: boolean | undefined;
  /** Fetched ahead by page hydration; ignored when placement is refreshed. */
  prefetchedProjection?: PrefetchedDestinationProjection | undefined;
  policyOperation?: PrincipalPolicyOperation | undefined;
  refresh?: boolean;
  onVerifiedCheckpoint?:
    | ((checkpoint: AccessManifestCheckpoint) => void)
    | undefined;
  remoteContainer: RemoteContainer;
  state: RemoteContainerHydrationState;
  isCurrent?: (() => boolean) | undefined;
};

/** A cached immutable role, or a freshly verified one with its signed parent. */
async function resolveDestinationRole(
  input: VerifyRemoteContainerDestinationInput,
): Promise<{
  freshlyVerified: boolean;
  parentId: string | null | undefined;
  role: DestinationRole;
} | null> {
  const { remoteContainer: listed, isCurrent } = input;
  const runtime = input.state.runtime;
  const cached = input.refresh
    ? undefined
    : cachedDestinationRole(runtime.infra.execSql, listed);
  // Ordinary parent edges are not immutable. A refresh authenticates current
  // placement; a forged root hint must also be corrected from a signed path.
  if (cached && !(cached.parentId === undefined && listed.parentId === null)) {
    return { freshlyVerified: false, parentId: cached.parentId, role: cached };
  }
  const verified = await verifyDestinationRole({
    heldBinding: input.heldBinding,
    policyOperation: input.policyOperation,
    prefetched: input.refresh ? undefined : input.prefetchedProjection,
    isCurrent,
    listed,
    runtime,
    verifyCurrentPlacement: input.refresh === true,
    onVerifiedCheckpoint: input.onVerifiedCheckpoint,
  });
  if (!verified) return null;
  return {
    freshlyVerified: true,
    parentId:
      input.refresh || listed.parentId === null
        ? verified.parentId
        : verified.role.parentId,
    role: verified.role,
  };
}

/**
 * A held ordinary binding was verified (or signed by this device) when it was
 * stored; a listing that repeats it needs no second proof. A listing the
 * caller already found superseded is refused.
 */
function heldOrdinaryBindingStands(
  input: VerifyRemoteContainerDestinationInput,
): boolean {
  if (input.supersededListing) {
    throw new KeyingVerificationError(
      "object_mismatch",
      "container was re-homed away from the listed organization",
    );
  }
  return (
    !input.refresh &&
    listingRepeatsHeldOrdinaryBinding(input.heldBinding, input.remoteContainer)
  );
}

async function persistVerifiedSessionRoleBestEffort(input: {
  readonly listed: RemoteContainer;
  readonly resetEpoch: number;
  readonly role: DestinationRole;
  readonly runtime: RemoteContainerHydrationState["runtime"];
}): Promise<void> {
  const { listed, resetEpoch, role, runtime } = input;
  const sessionUserId = runtime.auth.userId;
  // Only persist roles created by the active session user; other users' shared
  // roots can never satisfy the session-root check and must not grow the table.
  if (
    !sessionUserId ||
    role.createSignerUserId !== sessionUserId ||
    role.rootCreateSignerUserId !== sessionUserId
  ) {
    return;
  }
  try {
    await persistVerifiedSessionRole(
      runtime.infra.execSql,
      listed,
      role,
      resetEpoch,
    );
  } catch (error) {
    const message =
      "Container contents: failed to persist verified session role";
    if (runtime.util.logError) {
      runtime.util.logError(message, error);
    } else {
      runtime.util.log(message);
    }
  }
}

async function finalizeVerifiedDestinationRole(input: {
  readonly heldBinding: HeldContainerBinding | null;
  readonly isCurrent?: (() => boolean) | undefined;
  readonly listed: RemoteContainer;
  readonly resetEpoch: number;
  readonly resolved: NonNullable<
    Awaited<ReturnType<typeof resolveDestinationRole>>
  >;
  readonly runtime: RemoteContainerHydrationState["runtime"];
}): Promise<RemoteContainer | null> {
  const { isCurrent, listed, resetEpoch, resolved, runtime } = input;
  const { role, parentId } = resolved;
  // Fresh verification checked this binding before any placement pins.
  // A cached role still needs the held binding and replacement proof checked.
  if (!resolved.freshlyVerified) {
    await assertPermittedDestinationBinding({
      stillCurrent: isCurrent,
      heldBinding: input.heldBinding,
      listed,
      role,
      runtime,
    });
  }
  if (isCurrent?.() === false) return null;
  const epochCurrent =
    captureSessionRoleResetEpoch(
      runtime.infra.execSql,
      listed.organizationId,
    ) === resetEpoch;
  if (resolved.freshlyVerified && epochCurrent) {
    rememberDestinationRole(runtime.infra.execSql, listed, role);
  }
  assertAcknowledgedRootSigner({ listed, role, runtime });
  if (
    epochCurrent &&
    (resolved.freshlyVerified ||
      needsDurableSessionRolePersist(runtime.infra.execSql, listed, role))
  ) {
    await persistVerifiedSessionRoleBestEffort({
      listed,
      resetEpoch,
      role,
      runtime,
    });
  }
  if (isCurrent?.() === false) return null;
  return {
    ...listed,
    metadataDocumentId: role.metadataDocumentId,
    parentId: parentId === undefined ? listed.parentId : parentId,
    systemSlot: role.systemSlot,
  };
}

/**
 * Listing hints never establish a metadata target or a system/root role, and a
 * held folder keeps its organization and metadata target unless its own user
 * re-created it or its pinned founder authorized a verified replacement.
 * A conflicting proof is refused before placement pins
 * advance or its role is cached.
 */
export async function verifyRemoteContainerDestination(
  input: VerifyRemoteContainerDestinationInput,
): Promise<RemoteContainer | null> {
  const { remoteContainer: listed, state, isCurrent } = input;
  const runtime = state.runtime;
  return runWithSecurityIncidentReporting(
    runtime.util.reportSecurityIncident,
    {
      objectId: listed.id,
      objectKind: "container",
      operation: "container.destination.verify",
      organizationId: listed.organizationId,
    },
    async () => {
      if (heldOrdinaryBindingStands(input)) {
        return { ...listed, systemSlot: null };
      }
      if (input.refresh)
        runtime.apiClient.evictContainerWriterProjection(listed.id);
      const resetEpoch = captureSessionRoleResetEpoch(
        runtime.infra.execSql,
        listed.organizationId,
      );
      // A metadata root read before a reserved-group commit is reloaded once.
      const resolved = await resolveWithMetadataRootReload(
        input,
        resolveDestinationRole,
        () => runtime.apiClient.evictContainerWriterProjection(listed.id),
        runtime.organizations.withMetadataRootReload,
      ).catch((error: unknown) => {
        // Never re-serve a cached projection that failed verification.
        if (isKeyingVerificationError(error))
          runtime.apiClient.evictContainerWriterProjection(listed.id);
        throw error;
      });
      if (!resolved || isCurrent?.() === false) return null;
      return finalizeVerifiedDestinationRole({
        heldBinding: input.heldBinding,
        isCurrent,
        listed,
        resetEpoch,
        resolved,
        runtime,
      });
    },
  );
}
