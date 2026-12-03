import {
  type AccessEvent,
  computeAccessManifestHash,
  computeDocumentContentKeyTargetHash,
  DOCUMENT_CONTENT_KEY_WRAP_SUITE,
  type DocumentContentKeyTarget,
  type DocumentLinkSetManifestState,
  deriveDocumentLinkSetManifest,
  wrapContentKey,
} from "@tearleads/crypto";
import { bytesToBase64 } from "@tearleads/encoding";
import { isPlainObject as isPlainRecord } from "@tearleads/validators/isPlainObject";
import type { DocumentContentKeyTargetEnvelope } from "@tearleads/validators/request";
import type {
  ContainerWriterProjectionResponse,
  DocumentWriterProjectionResponse,
} from "@tearleads/validators/response";
import {
  MAX_DOCUMENT_SYNC_AUTHORIZATION_PATH_REFS,
  MAX_DOCUMENT_SYNC_CONTENT_KEY_TARGETS,
} from "@tearleads/validators/util";
import {
  assertContainerKekPathCurrent,
  assertDocumentKekPathsCurrent,
} from "../../../data/documents/shared/containerKek/containerKekCurrency";
import { buildDocumentLinkSetEventPlan } from "../../../data/documents/shared/events";
import {
  assertDocumentWriterProjectionConsistent,
  collectContainerKeksForDocumentSync,
  containerPathRefs,
  currentDocumentTargets,
  deriveDocumentTargetFromProjection,
  mergeTargetEnvelopes,
  readLinkedContainerIdsFromDocumentManifest,
  unwrapContainerKekPath,
  unwrapDocumentContentKeyFromWriterProjection,
  verifiedDocumentWrapTargets,
} from "../../../data/documents/shared/projection";
import {
  type ProjectionVerificationOptions,
  projectionVerificationOptions,
} from "../../../data/documents/shared/projection/projectionVerificationOptions";
import {
  assertDocumentManifestBundleConsistent,
  describeDocumentTargetKek,
  sortDocumentTargets,
  targetKey,
  uniqueSortedStrings,
} from "../../../data/documents/shared/readers";
import { deriveDocumentContentKeyCommitment } from "../../../data/documents/shared/sync/contentKeyCommitment";
import type {
  BuildDocumentLinkSetMutationPlanInput,
  DocumentCreateAuthor,
  DocumentLinkSetMutationOperation,
  DocumentLinkSetMutationPlan,
  DocumentLinkSetTargetState,
  MaterializedDocumentLinkSetMutationPlan,
} from "../../../data/documents/shared/types";
import { readCanonicalRecord } from "../../../data/keying/canonicalJson";
import type { PrincipalPolicyCache } from "../../../data/keyingProjectionVerification";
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

export function deriveDocumentLinkSetTargetState(input: {
  operation: DocumentLinkSetMutationOperation;
  targetContainerProjection: ContainerWriterProjectionResponse;
  writerProjection: DocumentWriterProjectionResponse;
}): DocumentLinkSetTargetState {
  const currentTargets = currentDocumentTargets(input.writerProjection);
  const currentLinkedContainerIds = readLinkedContainerIdsFromDocumentManifest(
    input.writerProjection,
  );
  const target = deriveDocumentTargetFromProjection(
    input.targetContainerProjection,
  );
  const currentTarget = currentTargets.find(
    (candidate) => candidate.containerId === target.containerId,
  );

  if (input.operation === "link") {
    if (currentTarget) {
      throw new Error("Document link target is already linked");
    }
    assertDocumentLinkTargetCapacity(currentTargets.length);
    assertDocumentLinkAuthorizationPathCapacity(
      input.writerProjection.authorizingContainerPaths.map(
        (projection) => projection.path.length,
      ),
      input.targetContainerProjection.path.length,
    );

    return {
      currentTargets,
      linkedContainerIds: uniqueSortedStrings([
        ...currentLinkedContainerIds,
        target.containerId,
      ]),
      target,
      targets: sortDocumentTargets([...currentTargets, target]),
    };
  }

  if (!currentTarget) {
    throw new Error("Document unlink target is not linked");
  }
  if (targetKey(currentTarget) !== targetKey(target)) {
    throw new Error("Document unlink target projection is stale");
  }

  const linkedContainerIds = currentLinkedContainerIds.filter(
    (containerId) => containerId !== target.containerId,
  );
  if (linkedContainerIds.length === 0) {
    throw new Error("Document unlink must leave a linked container");
  }

  return {
    currentTargets,
    linkedContainerIds,
    target,
    targets: currentTargets.filter(
      (candidate) => candidate.containerId !== target.containerId,
    ),
  };
}

export function assertDocumentLinkTargetCapacity(
  currentTargetCount: number,
): void {
  if (currentTargetCount >= MAX_DOCUMENT_SYNC_CONTENT_KEY_TARGETS) {
    throw new RangeError(
      `A document cannot be linked to more than ${MAX_DOCUMENT_SYNC_CONTENT_KEY_TARGETS} containers`,
    );
  }
}

export function assertDocumentLinkAuthorizationPathCapacity(
  currentPathLengths: readonly number[],
  targetPathLength: number,
): void {
  const totalReferences = currentPathLengths.reduce(
    (total, length) => total + length,
    targetPathLength,
  );
  if (totalReferences > MAX_DOCUMENT_SYNC_AUTHORIZATION_PATH_REFS) {
    throw new RangeError(
      `Document links cannot require more than ${MAX_DOCUMENT_SYNC_AUTHORIZATION_PATH_REFS} authorization references`,
    );
  }
}

async function wrapDocumentContentKeyForTargets(input: {
  contentKey: Uint8Array;
  contentKeyEpoch: number;
  documentId: string;
  keksByEpochId: ReadonlyMap<string, Uint8Array>;
  targets: readonly DocumentContentKeyTarget[];
}): Promise<DocumentContentKeyTargetEnvelope[]> {
  return Promise.all(
    sortDocumentTargets(input.targets).map(async (target) => {
      const targetKek = input.keksByEpochId.get(target.containerKeyEpochId);
      if (!targetKek) {
        throw new Error(
          `Document target KEK could not be unwrapped for ${describeDocumentTargetKek(target)}`,
        );
      }

      const wrapped = await wrapContentKey(input.contentKey, targetKek, {
        kind: "Document",
        objectId: input.documentId,
        contentKeyEpoch: input.contentKeyEpoch,
        containerId: target.containerId,
        containerKeyEpochId: target.containerKeyEpochId,
      });
      return {
        ...target,
        wrappedKey: bytesToBase64(wrapped.ciphertext),
        wrappingMetadata: {
          suite: DOCUMENT_CONTENT_KEY_WRAP_SUITE,
          iv: bytesToBase64(wrapped.iv),
        },
      };
    }),
  );
}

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

async function buildDocumentLinkSetMutationPlan({
  author,
  blobRewraps,
  contentKeyCommitment,
  contentKeyEpoch,
  eventId = crypto.randomUUID(),
  operation,
  signedAt = new Date().toISOString(),
  signedEvent,
  targetContainerProjection,
  targetEnvelopes,
  writerProjection,
}: BuildDocumentLinkSetMutationPlanInput): Promise<DocumentLinkSetMutationPlan> {
  const organizationId = await resolveDocumentLinkSetMutationOrganization({
    targetContainerProjection,
    writerProjection,
  });
  const targetState = deriveDocumentLinkSetTargetState({
    operation,
    targetContainerProjection,
    writerProjection,
  });
  const targetEnvelopesForRequest = mergeTargetEnvelopes(
    targetState.targets,
    targetEnvelopes,
  );
  const targetContainerPathRefs = containerPathRefs(
    targetContainerProjection.path,
  );
  const eventPlan = await buildDocumentLinkSetEventPlan({
    author,
    blobRewraps,
    eventId,
    operation,
    organizationId,
    signedAt,
    signedEvent,
    targetContainerPathRefs,
    targetState,
    writerProjection,
  });
  const previousEpoch = readDocumentLinkSetPreviousEpoch(writerProjection);

  const state: DocumentLinkSetManifestState = {
    version: 1,
    documentId: writerProjection.documentId,
    organizationId,
    epoch: previousEpoch + 1,
    previousManifestHash: writerProjection.documentManifest.manifestHash,
    eventHash: eventPlan.eventHash,
    linkedContainerIds: [...targetState.linkedContainerIds],
  };
  const manifest = await deriveDocumentLinkSetManifest(state);
  const manifestHash = await computeAccessManifestHash(manifest);
  const targetHash = await computeDocumentContentKeyTargetHash(
    targetState.targets,
  );

  return {
    body: eventPlan.body,
    contentKeyEpoch,
    documentId: writerProjection.documentId,
    event: eventPlan.event,
    eventHash: eventPlan.eventHash,
    manifest,
    manifestHash,
    operation,
    request: {
      event: readCanonicalRecord(eventPlan.event, "Document link-set event"),
      body: readCanonicalRecord(eventPlan.body, "Document link-set body"),
      expectedManifestHash: manifestHash,
      targetContainerPathRefs,
      authorizingContainerPathRefs: eventPlan.authorizingContainerPathRefs,
      contentKeyBundle: {
        contentKeyCommitment,
        contentKeyEpoch,
        linkSetManifestHash: manifestHash,
        targetHash,
        targets: targetEnvelopesForRequest,
      },
    },
    state,
    targetHash,
    targets: sortDocumentTargets(targetState.targets),
  };
}

export async function buildMaterializedDocumentLinkSetMutationPlan(
  input: {
    author: DocumentCreateAuthor;
    expectedSubtreeRoot?: SubtreePurgeRoot | undefined;
    prepareBlobRewraps: (
      targets: readonly DocumentContentKeyTarget[],
    ) => Promise<BuildDocumentLinkSetMutationPlanInput["blobRewraps"]>;
    contentKey?: Uint8Array | undefined;
    eventId?: string | undefined;
    execSql?: ExecSql | undefined;
    operation: DocumentLinkSetMutationOperation;
    signedAt?: string | undefined;
    signedEvent?: AccessEvent | undefined;
    targetContainerProjection: ContainerWriterProjectionResponse;
    targetSecretKey: UnwrapSecretKey;
    writerProjection: DocumentWriterProjectionResponse;
  } & ProjectionVerificationOptions,
): Promise<MaterializedDocumentLinkSetMutationPlan> {
  const verificationOptions = projectionVerificationOptions(input);
  const principalPolicyCache: PrincipalPolicyCache = new Map();
  await assertDocumentWriterProjectionConsistent(input.writerProjection, {
    execSql: input.execSql,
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
  const targetState = deriveDocumentLinkSetTargetState({
    operation: input.operation,
    targetContainerProjection: input.targetContainerProjection,
    writerProjection: input.writerProjection,
  });
  assertLinkSetWriteKeksCurrent(input, targetState.linkedContainerIds);
  const currentContentKey = await unwrapDocumentContentKeyFromWriterProjection({
    execSql: input.execSql,
    secretKey: input.targetSecretKey,
    writerProjection: input.writerProjection,
    ...verificationOptions,
  });
  const contentKeyRotated = input.operation === "unlink";
  const contentKey = contentKeyRotated
    ? (input.contentKey ?? crypto.getRandomValues(new Uint8Array(32)))
    : currentContentKey;
  if (contentKey.byteLength !== 32) {
    throw new Error("Document content key must be 32 bytes");
  }
  // A link carries the existing envelopes forward at the same epoch; an
  // unlink rotates to a fresh key at the next one.
  const contentKeyEpoch =
    input.writerProjection.contentKeyBundle.contentKeyEpoch +
    (contentKeyRotated ? 1 : 0);
  const targetEnvelopes = await buildLinkSetTargetEnvelopes(input, {
    contentKey,
    contentKeyEpoch,
    targetState,
  });

  const plan = await buildDocumentLinkSetMutationPlan({
    author: input.author,
    blobRewraps: await input.prepareBlobRewraps(targetState.targets),
    // A link repeats the commitment the unwrap just checked; an unlink
    // commits to its fresh key.
    contentKeyCommitment: await deriveDocumentContentKeyCommitment({
      contentKey,
      contentKeyEpoch,
      documentId: input.writerProjection.documentId,
    }),
    contentKeyEpoch,
    eventId: input.eventId,
    operation: input.operation,
    signedAt: input.signedAt,
    signedEvent: input.signedEvent,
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

async function buildLinkSetTargetEnvelopes(
  input: Parameters<typeof buildMaterializedDocumentLinkSetMutationPlan>[0],
  wrap: {
    contentKey: Uint8Array;
    contentKeyEpoch: number;
    targetState: ReturnType<typeof deriveDocumentLinkSetTargetState>;
  },
): Promise<DocumentContentKeyTargetEnvelope[]> {
  const verificationOptions = projectionVerificationOptions(input);
  const sealing = {
    contentKey: wrap.contentKey,
    contentKeyEpoch: wrap.contentKeyEpoch,
    documentId: input.writerProjection.documentId,
  };
  if (input.operation === "link") {
    return [
      ...input.writerProjection.contentKeyBundle.targets,
      ...(await wrapDocumentContentKeyForTargets({
        ...sealing,
        keksByEpochId: await unwrapContainerKekPath({
          execSql: input.execSql,
          projection: input.targetContainerProjection,
          secretKey: input.targetSecretKey,
          ...verificationOptions,
        }),
        targets: [wrap.targetState.target],
      })),
    ];
  }
  return wrapDocumentContentKeyForTargets({
    ...sealing,
    keksByEpochId: (
      await collectContainerKeksForDocumentSync({
        execSql: input.execSql,
        secretKey: input.targetSecretKey,
        writerProjection: input.writerProjection,
        ...verificationOptions,
      })
    ).keksByEpochId,
    // The rotated key is wrapped only to verified current heads of the
    // remaining linked containers, never to a server-listed epoch.
    targets: verifiedDocumentWrapTargets({
      linkedContainerIds: wrap.targetState.linkedContainerIds,
      serverTargets: wrap.targetState.targets,
      writerProjection: input.writerProjection,
    }),
  });
}

function assertLinkSetWriteKeksCurrent(
  input: Pick<
    Parameters<typeof buildMaterializedDocumentLinkSetMutationPlan>[0],
    "writerProjection" | "targetContainerProjection" | "operation"
  >,
  linkedContainerIds: readonly string[],
): void {
  // Unlink can escape a stale branch; only recipients of the successor key must be current.
  assertDocumentKekPathsCurrent(
    input.writerProjection,
    new Set(linkedContainerIds),
  );
  if (input.operation === "link") {
    assertContainerKekPathCurrent(
      input.targetContainerProjection.containerKeks,
    );
  }
}
