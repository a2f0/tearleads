import {
  computeAccessManifestHash,
  computeDocumentContentKeyTargetHash,
  type DocumentContentKeyTarget,
  type DocumentLinkSetManifestState,
  deriveDocumentLinkSetManifest,
  type VerifiedDocumentContentKeyKeyringEntry,
} from "@tearleads/crypto";
import { isPlainObject as isPlainRecord } from "@tearleads/validators/isPlainObject";
import type {
  ContainerWriterProjectionResponse,
  DocumentWriterProjectionResponse,
} from "@tearleads/validators/response";
import {
  type DocumentDekLogApi,
  recoverDocumentContentKeysForRotation,
} from "../../../data/documents/shared/documentDek";
import { buildDocumentLinkSetEventPlan } from "../../../data/documents/shared/events";
import {
  assertDocumentWriterProjectionConsistent,
  collectContainerKeksForDocumentSync,
  containerPathRefs,
  mergeTargetEnvelopes,
  unwrapContainerKekPath,
  unwrapDocumentContentKeyFromBundle,
} from "../../../data/documents/shared/projection";
import {
  type ProjectionVerificationOptions,
  projectionVerificationOptions,
} from "../../../data/documents/shared/projection/projectionVerificationOptions";
import {
  assertDocumentManifestBundleConsistent,
  sortDocumentTargets,
} from "../../../data/documents/shared/readers";
import { deriveDocumentContentKeyCommitment } from "../../../data/documents/shared/sync/contentKeyCommitment";
import type {
  BuildDocumentLinkSetMutationPlanInput,
  DocumentCreateAuthor,
  DocumentLinkSetMutationOperation,
  DocumentLinkSetMutationPlan,
  MaterializedDocumentLinkSetMutationPlan,
} from "../../../data/documents/shared/types";
import { readCanonicalRecord } from "../../../data/keying/canonicalJson";
import type {
  DocumentWriterProjectionAuthorization,
  PrincipalPolicyCache,
  ProjectionUserKeyResolver,
} from "../../../data/keyingProjectionVerification";
import type { UnwrapSecretKey } from "../../../data/shared/unwrapSecretKeys";
import type { ExecSql } from "../../../data/sqlite/sqlSchema";
import {
  assertSubtreePurgePath,
  type SubtreePurgeRoot,
} from "../purge/subtreePurgeScope";
import {
  assertDocumentLinkAuthorAccess,
  verifyDocumentLinkSetCurrentPolicies,
} from "./linkSetAuthority";
import {
  linkSetContentKeyBundleRequest,
  resolveLinkSetBundleArtifacts,
} from "./linkSetBundleArtifacts";
import {
  assertDocumentLinkAuthorizationPathCapacity,
  assertDocumentLinkTargetCapacity,
  assertLinkSetWriteKeksCurrent,
  buildLinkSetTargetEnvelopes,
  deriveDocumentLinkSetTargetState,
} from "./linkSetTargets";

export {
  assertDocumentLinkAuthorizationPathCapacity,
  assertDocumentLinkTargetCapacity,
};

// Resolve the organization a link/unlink mutation belongs to: the document's
// own org (from its manifest), which must equal the target container's org —
// both are owned by the same organization. The acting member's personal org is
// intentionally not part of this check; a member may link documents within any
// org they belong to. Returns the document org so the plan stamps it onto the
// signed event and manifest rather than the author's org.
async function resolveDocumentLinkSetMutationOrganization(input: {
  targetContainerProjection: ContainerWriterProjectionResponse;
  writerProjection: DocumentWriterProjectionResponse;
}): Promise<string> {
  const manifestIdentity = await assertDocumentManifestBundleConsistent({
    bundle: input.writerProjection.documentManifest,
    label: "Document link-set manifest",
  });
  if (
    manifestIdentity.organizationId !==
    input.targetContainerProjection.organizationId
  ) {
    throw new Error("Document target container organization mismatch");
  }

  return manifestIdentity.organizationId;
}

function readDocumentLinkSetPreviousEpoch(
  writerProjection: DocumentWriterProjectionResponse,
): number {
  const previousState = writerProjection.documentManifest.state;
  const previousEpoch = isPlainRecord(previousState)
    ? Reflect.get(previousState, "epoch")
    : undefined;
  if (
    typeof previousEpoch !== "number" ||
    !Number.isInteger(previousEpoch) ||
    previousEpoch <= 0
  ) {
    throw new Error("Document link-set previous epoch is invalid");
  }

  return previousEpoch;
}

async function buildDocumentLinkSetMutationPlan(
  input: BuildDocumentLinkSetMutationPlanInput & {
    contentKey?: Uint8Array | undefined;
    contentKeyRotated?: boolean | undefined;
    priorEntries?:
      | readonly VerifiedDocumentContentKeyKeyringEntry[]
      | undefined;
  },
): Promise<DocumentLinkSetMutationPlan> {
  const signedAt = input.signedAt ?? new Date().toISOString();
  const organizationId =
    await resolveDocumentLinkSetMutationOrganization(input);
  const targetState = deriveDocumentLinkSetTargetState(input);
  const targetContainerPathRefs = containerPathRefs(
    input.targetContainerProjection.path,
  );
  const eventPlan = await buildDocumentLinkSetEventPlan({
    ...input,
    eventId: input.eventId ?? crypto.randomUUID(),
    organizationId,
    signedAt,
    targetContainerPathRefs,
    targetState,
  });
  const state: DocumentLinkSetManifestState = {
    version: 1,
    documentId: input.writerProjection.documentId,
    organizationId,
    epoch: readDocumentLinkSetPreviousEpoch(input.writerProjection) + 1,
    previousManifestHash: input.writerProjection.documentManifest.manifestHash,
    eventHash: eventPlan.eventHash,
    linkedContainerIds: [...targetState.linkedContainerIds],
  };
  const manifest = await deriveDocumentLinkSetManifest(state);
  const manifestHash = await computeAccessManifestHash(manifest);
  const targetHash = await computeDocumentContentKeyTargetHash(
    targetState.targets,
  );
  const contentKeyRotated =
    input.contentKeyRotated ?? input.operation === "unlink";
  const resolved = await resolveLinkSetBundleArtifacts({
    ...input,
    authorizingContainerPathRefs: eventPlan.authorizingContainerPathRefs,
    contentKeyRotated,
    manifestHash,
    organizationId,
    providedArtifacts: input.contentKeyArtifacts,
    signedAt,
    targets: targetState.targets,
  });
  return {
    body: eventPlan.body,
    contentKeyArtifacts: resolved.contentKeyArtifacts,
    contentKeyEpoch: input.contentKeyEpoch,
    documentId: input.writerProjection.documentId,
    event: eventPlan.event,
    eventHash: eventPlan.eventHash,
    manifest,
    manifestHash,
    operation: input.operation,
    request: {
      event: readCanonicalRecord(eventPlan.event, "Document link-set event"),
      body: readCanonicalRecord(eventPlan.body, "Document link-set body"),
      expectedManifestHash: manifestHash,
      targetContainerPathRefs,
      authorizingContainerPathRefs: eventPlan.authorizingContainerPathRefs,
      contentKeyBundle: linkSetContentKeyBundleRequest({
        ...resolved,
        contentKeyEpoch: input.contentKeyEpoch,
        contentKeyRotated,
        manifestHash,
        targetEnvelopes: mergeTargetEnvelopes(
          targetState.targets,
          input.targetEnvelopes,
        ),
        targetHash,
      }),
    },
    state,
    targetHash,
    targets: sortDocumentTargets(targetState.targets),
  };
}

async function resolveLinkSetContentKeyState(input: {
  readonly collectedKeks: Awaited<
    ReturnType<typeof collectContainerKeksForDocumentSync>
  >;
  readonly contentKey?: Uint8Array | undefined;
  readonly dekLogApi?: DocumentDekLogApi | undefined;
  readonly operation: DocumentLinkSetMutationOperation;
  readonly resolveProjectionUserKey?: ProjectionUserKeyResolver | undefined;
  readonly trustedLocalProjection?: boolean | undefined;
  readonly writerAuthorization?:
    | DocumentWriterProjectionAuthorization
    | undefined;
  readonly writerProjection: DocumentWriterProjectionResponse;
}) {
  const currentContentKey = await unwrapDocumentContentKeyFromBundle(
    input.writerProjection.contentKeyBundle,
    input.writerProjection.documentId,
    input.collectedKeks.keksByEpochId,
    input.collectedKeks.predecessorFailuresByEpochId,
    input.collectedKeks.unattributedPredecessorFailuresByContainerId,
  );
  // Unlinks always rotate the content key, and links rotate when healing a
  // stale content-key bundle whose stored targets predate a container KEK
  // rotation (for example after a folder revocation before any edit).
  const contentKeyRotated =
    input.operation === "unlink" ||
    input.writerProjection.contentKeyBundleStale === true;
  const contentKey = contentKeyRotated
    ? (input.contentKey ?? crypto.getRandomValues(new Uint8Array(32)))
    : currentContentKey;
  if (contentKey.byteLength !== 32) {
    throw new Error("Document content key must be 32 bytes");
  }
  const priorEntries = contentKeyRotated
    ? await recoverDocumentContentKeysForRotation({
        apiClient: input.dekLogApi,
        containerKeksByEpochId: input.collectedKeks.keksByEpochId,
        currentBundle: input.writerProjection.contentKeyBundle,
        currentContentKey,
        documentId: input.writerProjection.documentId,
        resolveUserKey: input.resolveProjectionUserKey,
        trustedLocalProjection: input.trustedLocalProjection,
        writerAuthorization: input.writerAuthorization,
      })
    : undefined;
  // A healthy link carries existing envelopes forward at the same epoch; an
  // unlink or a stale-bundle healing link rotates to a fresh key at the next.
  const contentKeyEpoch =
    input.writerProjection.contentKeyBundle.contentKeyEpoch +
    (contentKeyRotated ? 1 : 0);
  return { contentKey, contentKeyEpoch, contentKeyRotated, priorEntries };
}

async function resolveLinkSetTargetKeks(input: {
  readonly collectedKeks: ReadonlyMap<string, Uint8Array>;
  readonly execSql?: ExecSql | undefined;
  readonly operation: DocumentLinkSetMutationOperation;
  readonly principalPolicyCache: PrincipalPolicyCache;
  readonly targetContainerProjection: ContainerWriterProjectionResponse;
  readonly targetSecretKey: UnwrapSecretKey;
  readonly verificationOptions: ProjectionVerificationOptions;
}): Promise<ReadonlyMap<string, Uint8Array>> {
  if (input.operation !== "link") {
    return input.collectedKeks;
  }
  const targetPathKeks = await unwrapContainerKekPath({
    execSql: input.execSql,
    knownContainerKeks: input.collectedKeks,
    principalPolicyCache: input.principalPolicyCache,
    projection: input.targetContainerProjection,
    secretKey: input.targetSecretKey,
    ...input.verificationOptions,
  });
  return new Map([...input.collectedKeks, ...targetPathKeks]);
}

type BuildMaterializedDocumentLinkSetMutationPlanInput = {
  author: DocumentCreateAuthor;
  dekLogApi?: DocumentDekLogApi | undefined;
  expectedSubtreeRoot?: SubtreePurgeRoot | undefined;
  prepareBlobRewraps: (
    targets: readonly DocumentContentKeyTarget[],
  ) => Promise<BuildDocumentLinkSetMutationPlanInput["blobRewraps"]>;
  contentKey?: Uint8Array | undefined;
  eventId?: string | undefined;
  execSql?: ExecSql | undefined;
  operation: DocumentLinkSetMutationOperation;
  signedAt?: string | undefined;
  targetContainerProjection: ContainerWriterProjectionResponse;
  targetSecretKey: UnwrapSecretKey;
  writerProjection: DocumentWriterProjectionResponse;
} & ProjectionVerificationOptions;

async function verifyLinkSetMaterializationInputs(
  input: BuildMaterializedDocumentLinkSetMutationPlanInput,
  verificationOptions: ProjectionVerificationOptions,
) {
  const principalPolicyCache: PrincipalPolicyCache = new Map();
  let writerAuthorization: DocumentWriterProjectionAuthorization | undefined;
  await assertDocumentWriterProjectionConsistent(input.writerProjection, {
    allowStaleContentKeyBundle: true,
    execSql: input.execSql,
    onVerifiedAuthorization: (authorization) => {
      writerAuthorization = authorization;
    },
    principalPolicyCache,
    ...verificationOptions,
  });
  await verifyDocumentLinkSetCurrentPolicies({
    execSql: input.execSql,
    principalPolicyCache,
    targetContainerProjection: input.targetContainerProjection,
    writerProjection: input.writerProjection,
    ...verificationOptions,
  });
  assertSubtreePurgePath(
    input.targetContainerProjection.path,
    input.expectedSubtreeRoot,
  );
  if (input.resolveProjectionUserKey)
    assertDocumentLinkAuthorAccess({
      ...input,
      principalPolicies: [...principalPolicyCache.values()],
    });
  return { principalPolicyCache, writerAuthorization };
}

export async function buildMaterializedDocumentLinkSetMutationPlan(
  input: BuildMaterializedDocumentLinkSetMutationPlanInput,
): Promise<MaterializedDocumentLinkSetMutationPlan> {
  const verificationOptions = projectionVerificationOptions(input);
  const { principalPolicyCache, writerAuthorization } =
    await verifyLinkSetMaterializationInputs(input, verificationOptions);
  const targetState = deriveDocumentLinkSetTargetState({
    operation: input.operation,
    targetContainerProjection: input.targetContainerProjection,
    writerProjection: input.writerProjection,
  });
  assertLinkSetWriteKeksCurrent(input, targetState.linkedContainerIds);
  const collectedKeks = await collectContainerKeksForDocumentSync({
    execSql: input.execSql,
    principalPolicyCache,
    secretKey: input.targetSecretKey,
    writerProjection: input.writerProjection,
    ...verificationOptions,
  });
  const { contentKey, contentKeyEpoch, contentKeyRotated, priorEntries } =
    await resolveLinkSetContentKeyState({
      collectedKeks,
      contentKey: input.contentKey,
      dekLogApi: input.dekLogApi,
      operation: input.operation,
      resolveProjectionUserKey: input.resolveProjectionUserKey,
      trustedLocalProjection: input.trustedLocalProjection,
      writerAuthorization,
      writerProjection: input.writerProjection,
    });
  const targetKeks = await resolveLinkSetTargetKeks({
    collectedKeks: collectedKeks.keksByEpochId,
    execSql: input.execSql,
    operation: input.operation,
    principalPolicyCache,
    targetContainerProjection: input.targetContainerProjection,
    targetSecretKey: input.targetSecretKey,
    verificationOptions,
  });
  const targetEnvelopes = await buildLinkSetTargetEnvelopes(input, {
    contentKey,
    contentKeyEpoch,
    contentKeyRotated,
    knownContainerKeks: targetKeks,
    targetState,
  });

  const plan = await buildDocumentLinkSetMutationPlan({
    author: input.author,
    blobRewraps: await input.prepareBlobRewraps(targetState.targets),
    contentKey,
    contentKeyCommitment: await deriveDocumentContentKeyCommitment({
      contentKey,
      contentKeyEpoch,
      documentId: input.writerProjection.documentId,
    }),
    contentKeyEpoch,
    contentKeyRotated,
    eventId: input.eventId,
    operation: input.operation,
    priorEntries,
    signedAt: input.signedAt,
    targetContainerProjection: input.targetContainerProjection,
    targetEnvelopes,
    writerProjection: input.writerProjection,
  });

  return {
    contentKey,
    contentKeyRotated,
    plan,
  };
}
