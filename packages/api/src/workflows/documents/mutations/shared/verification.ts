import type {
  DatabaseSession,
  DatabaseTransaction,
} from "@tearleads/api-shared/postgres";
import type {
  PrincipalPolicyAuthorization,
  VerifiedAccessEvent,
  VerifiedContainerAccessManifest,
  VerifiedDocumentLinkSetManifest,
} from "@tearleads/crypto";
import {
  readKeyingCanonicalJson,
  verifyDocumentLinkSetManifest,
  verifySignedAccessEvent,
} from "@tearleads/crypto";
import type {
  DocumentCreateRequest,
  DocumentLinkSetMutationRequest,
  DocumentSyncRequest,
} from "@tearleads/validators/request";
import {
  getAccessManifestBundles,
  getCurrentAccessManifestHead,
  type StoredAccessManifestHead,
} from "../../../../access/read/accessManifestStore";
import type { resolveCurrentDocumentKekTargets as resolveTargets } from "../../../../access/read/documentKekTargets";
import { readProjectionAccessEvent } from "../../../../keyingProjectionRecords";
import { createContainerWriterProjectionContext } from "../../../containers/writerProjection/context";
import { toManifestBundleResponse } from "../../../containers/writerProjection/records";
import type { ContainerWriterProjectionContext } from "../../../containers/writerProjection/types";
import { loadPrincipalPoliciesForContainerPaths } from "../../../principals/reads/principalPolicyProjection";
import { loadArtifactSignerPublicKey } from "../../../signerPublicKey";
import {
  StoredDocumentManifestError,
  verifyStoredDocumentManifest,
} from "../../storedDocumentManifestVerification";
import {
  DocumentMutationError,
  documentShapeError,
  documentSyncStateStale,
} from "../errors";
import type { DocumentWriteAuthorizationProof } from "../types";
import {
  assertCurrentContainerPathRefGroups,
  assertCurrentContainerPathRefs,
  type LockedContainerHeadRows,
} from "./currentContainerPaths";

import { assertDocumentAccessEventDependenciesMatchRequest as assertDependencies } from "./eventDependencies";
import { verifiedDocumentKekTargetsFromResolved } from "./records";

type CurrentDocumentKekTargets = Awaited<ReturnType<typeof resolveTargets>>;

export { assertCurrentContainerPathRefGroups, assertCurrentContainerPathRefs };

export async function verifyDocumentEvent(input: {
  readonly body: unknown;
  readonly executor: DatabaseTransaction;
  readonly expectedDocumentId?: string;
  readonly expectedEventType?:
    | "document.link"
    | "document.purge"
    | "document.unlink";
  readonly event: Record<string, unknown>;
  readonly fingerprint: string;
  readonly userId: string;
}): Promise<VerifiedAccessEvent> {
  const event = readProjectionAccessEvent(
    input.event,
    "Document event",
    documentShapeError,
  );

  // The session must be the signer's. Which of the user's keys signed is
  // settled below, where the key is resolved and the signature verified.
  if (event.signerUserId !== input.userId) {
    throw new DocumentMutationError("Forbidden", 403);
  }

  if (
    input.expectedEventType !== undefined &&
    event.eventType !== input.expectedEventType
  ) {
    throw new DocumentMutationError("Unexpected document event type", 400);
  }

  if (
    input.expectedDocumentId !== undefined &&
    event.objectId !== input.expectedDocumentId
  ) {
    throw new DocumentMutationError("Document id mismatch", 400);
  }

  const verifiedEvent = await verifySignedAccessEvent({
    body: readKeyingCanonicalJson(input.body, "Document access event body"),
    event,
    signerPublicKey: await loadArtifactSignerPublicKey(input.executor, {
      artifact: { deviceName: event.signerDeviceId },
      fingerprint: event.signerKeyFingerprint,
      userId: input.userId,
      error: (message, status) => new DocumentMutationError(message, status),
    }),
  });

  if (!verifiedEvent.ok) {
    throw verifiedEvent.error;
  }

  return verifiedEvent.value;
}

export async function verifyDocumentManifestFromRequest(input: {
  readonly context?: ContainerWriterProjectionContext | undefined;
  readonly event: VerifiedAccessEvent;
  readonly executor: DatabaseTransaction;
  readonly lockedContainerHeads?: LockedContainerHeadRows;
  readonly request: DocumentCreateRequest;
  readonly verifiedPrincipalPolicies?:
    | readonly PrincipalPolicyAuthorization[]
    | undefined;
}): Promise<{
  readonly context: ContainerWriterProjectionContext;
  readonly manifest: VerifiedDocumentLinkSetManifest;
  readonly principalPolicies: readonly PrincipalPolicyAuthorization[];
}> {
  assertDependencies(input.request, input.event.event);
  const context =
    input.context ??
    createContainerWriterProjectionContext(
      input.executor,
      input.verifiedPrincipalPolicies,
    );
  // Run sequentially because both reads share one transaction connection.
  const targetContainerPath = await assertCurrentContainerPathRefs(
    input.executor,
    input.request.targetContainerPathRefs,
    "targetContainerPathRefs",
    input.lockedContainerHeads,
    context,
  );
  const authorizingContainerPaths = await assertCurrentContainerPathRefGroups(
    input.executor,
    input.request.authorizingContainerPathRefs,
    "authorizingContainerPathRefs",
    input.lockedContainerHeads,
    context,
  );
  const principalPolicies = await loadPrincipalPoliciesForContainerPaths(
    input.executor,
    [
      ...(targetContainerPath ? [targetContainerPath] : []),
      ...(authorizingContainerPaths ?? []),
    ],
    input.verifiedPrincipalPolicies,
  );
  // The request carries only the hash: the initial manifest is derived from
  // the signed event and the target path, and must hash to it.
  const result = await verifyDocumentLinkSetManifest({
    event: input.event,
    expectedManifestHash: input.request.expectedManifestHash,
    // A create is the initial link-set manifest: there is no predecessor.
    previousManifest: null,
    principalPolicies,
    ...(targetContainerPath !== undefined ? { targetContainerPath } : {}),
    ...(authorizingContainerPaths !== undefined
      ? { authorizingContainerPaths }
      : {}),
  });

  if (!result.ok) {
    throw result.error;
  }

  return { context, manifest: result.value, principalPolicies };
}

interface VerifiedDocumentLinkSetMutationAuthorization {
  readonly authorizingContainerPaths: readonly (readonly VerifiedContainerAccessManifest[])[];
  readonly manifest: VerifiedDocumentLinkSetManifest;
  readonly principalPolicies: readonly PrincipalPolicyAuthorization[];
  readonly targetContainerPath?:
    | readonly VerifiedContainerAccessManifest[]
    | undefined;
}

export async function verifyDocumentLinkSetMutationAuthorizationFromRequest(input: {
  readonly event: VerifiedAccessEvent;
  readonly executor: DatabaseTransaction;
  readonly lockedContainerHeads?: LockedContainerHeadRows;
  readonly previousManifest: VerifiedDocumentLinkSetManifest;
  readonly request: DocumentLinkSetMutationRequest;
}): Promise<VerifiedDocumentLinkSetMutationAuthorization> {
  assertDependencies(input.request, input.event.event);
  const context = createContainerWriterProjectionContext(input.executor);
  // Run sequentially: this verification runs inside a transaction, so both
  // reads share one pinned connection. Concurrent issue only trips pg's
  // already-executing-query deprecation without buying any parallelism.
  const targetContainerPath = await assertCurrentContainerPathRefs(
    input.executor,
    input.request.targetContainerPathRefs,
    "targetContainerPathRefs",
    input.lockedContainerHeads,
    context,
  );
  const authorizingContainerPaths = await assertCurrentContainerPathRefGroups(
    input.executor,
    input.request.authorizingContainerPathRefs,
    "authorizingContainerPathRefs",
    input.lockedContainerHeads,
    context,
  );
  const principalPolicies = await loadPrincipalPoliciesForContainerPaths(
    input.executor,
    [
      ...(targetContainerPath ? [targetContainerPath] : []),
      ...(authorizingContainerPaths ?? []),
    ],
  );
  // The request carries only the hash: the manifest is derived from the
  // signed event and the cited heads, and must hash to it.
  const result = await verifyDocumentLinkSetManifest({
    event: input.event,
    expectedManifestHash: input.request.expectedManifestHash,
    previousManifest: input.previousManifest,
    principalPolicies,
    ...(targetContainerPath !== undefined ? { targetContainerPath } : {}),
    ...(authorizingContainerPaths !== undefined
      ? { authorizingContainerPaths }
      : {}),
  });

  if (!result.ok) {
    throw result.error;
  }

  return {
    authorizingContainerPaths: authorizingContainerPaths ?? [],
    manifest: result.value,
    principalPolicies,
    ...(targetContainerPath === undefined ? {} : { targetContainerPath }),
  };
}

/** Resolve and re-verify a stored link-set; a miss is store corruption. */
async function resolveStoredDocumentManifest(
  manifestHash: string,
  executor: DatabaseSession,
  sharedContext?: ContainerWriterProjectionContext,
): Promise<VerifiedDocumentLinkSetManifest> {
  const stored = (await getAccessManifestBundles([manifestHash], executor)).get(
    manifestHash,
  );
  if (stored?.manifest.objectKind !== "document") {
    throw new Error(
      `Document link-set manifest ${manifestHash} is missing from the access manifest store`,
    );
  }
  const containerContext =
    sharedContext ?? createContainerWriterProjectionContext(executor);
  containerContext.verificationMarkers.seed(stored);
  try {
    return await verifyStoredDocumentManifest({
      bundle: toManifestBundleResponse(stored),
      containerContext,
    });
  } catch (error) {
    if (error instanceof StoredDocumentManifestError) {
      throw new DocumentMutationError(error.message, 409);
    }
    throw error;
  }
}

/**
 * Resolve a document's CURRENT link-set manifest (its head) from the store. The
 * writer no longer echoes the signed bundle back; freshness is enforced by the
 * signed event / write-header the caller verifies against this manifest's hash —
 * a stale client signed against a superseded head is rejected there (link-set:
 * event.previousManifestHash; blob: write-header accessManifestHash).
 */
export async function loadCurrentDocumentManifest(
  documentId: string,
  executor: DatabaseSession,
  lockedHead?: StoredAccessManifestHead | null,
): Promise<VerifiedDocumentLinkSetManifest> {
  const head =
    lockedHead !== undefined
      ? lockedHead
      : await getCurrentAccessManifestHead("document", documentId, executor);
  if (!head) {
    throw new DocumentMutationError("Document manifest head missing", 404);
  }
  return resolveStoredDocumentManifest(head.manifestHash, executor);
}

/**
 * Sync-path variant: the current head hash is already in currentTargets, and the
 * client supplies expectedLinkSetManifestHash which must equal it (409 stale) as
 * an explicit optimistic-concurrency pin, the same one the content-key path uses.
 */
async function resolveCurrentDocumentManifestForWrite(input: {
  readonly context?: ContainerWriterProjectionContext | undefined;
  readonly currentTargets: CurrentDocumentKekTargets;
  readonly executor: DatabaseTransaction;
  readonly request: DocumentSyncRequest;
}): Promise<VerifiedDocumentLinkSetManifest> {
  const headManifestHash = input.currentTargets.linkSetManifestHash;
  if (input.request.expectedLinkSetManifestHash !== headManifestHash) {
    throw documentSyncStateStale("Document link-set manifest hash is stale");
  }
  return resolveStoredDocumentManifest(
    headManifestHash,
    input.executor,
    input.context,
  );
}

/**
 * `lockedContainerHeads` are the write frontier's FOR SHARE rows; the path
 * freshness pin uses them and reads only heads the lock did not return.
 */
export async function verifySyncWriteAuthorizationProof(input: {
  readonly context?: ContainerWriterProjectionContext | undefined;
  readonly currentTargets: CurrentDocumentKekTargets;
  readonly documentId: string;
  readonly executor: DatabaseTransaction;
  readonly lockedContainerHeads?: LockedContainerHeadRows;
  readonly request: DocumentSyncRequest;
  readonly verifiedPrincipalPolicies?:
    | readonly PrincipalPolicyAuthorization[]
    | undefined;
}): Promise<DocumentWriteAuthorizationProof | null> {
  if (input.request.outgoingUpdates.length === 0) {
    return null;
  }
  if (!input.request.authorizingContainerPathRefs) {
    throw new DocumentMutationError(
      "Document write authorization paths are required",
      400,
    );
  }

  const context =
    input.context ??
    createContainerWriterProjectionContext(
      input.executor,
      input.verifiedPrincipalPolicies,
    );
  const documentManifest = await resolveCurrentDocumentManifestForWrite({
    ...input,
    context,
  });

  const authorizingContainerPaths = await assertCurrentContainerPathRefGroups(
    input.executor,
    input.request.authorizingContainerPathRefs,
    "authorizingContainerPathRefs",
    input.lockedContainerHeads,
    context,
  );
  if (!authorizingContainerPaths || authorizingContainerPaths.length === 0) {
    throw new DocumentMutationError(
      "Document write authorization paths are required",
      400,
    );
  }
  const principalPolicies = await loadPrincipalPoliciesForContainerPaths(
    input.executor,
    authorizingContainerPaths,
    input.verifiedPrincipalPolicies,
  );

  return {
    authorizingContainerPaths,
    documentKekTargets: verifiedDocumentKekTargetsFromResolved(
      input.currentTargets,
    ),
    documentManifest,
    principalPolicies,
  };
}
