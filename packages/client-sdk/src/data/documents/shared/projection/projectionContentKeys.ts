import {
  ContentKeyEnvelopeError,
  type ContentKeyEnvelopeKind,
  computeDocumentContentKeyTargetHash,
  unwrapContentKeyFromContainerKek,
  type VerifiedContainerAccessManifest,
  wrapContentKeyToContainerPublicKey,
} from "@tearleads/crypto";
import type { DocumentContentKeyTargetEnvelope } from "@tearleads/validators/request";
import type {
  ContainerWriterProjectionResponse,
  DocumentContentKeyBundleResponse,
  DocumentWriterProjectionResponse,
} from "@tearleads/validators/response";
import type {
  DocumentWriterProjectionAuthorization,
  PrincipalPolicyCache,
  ProjectionUserKeyResolver,
} from "../../../keyingProjectionVerification";
import { documentContainerProjections } from "../../../keyingProjectionVerification/document/documentContainerProjections";
import { throwKeyingVerificationErrorWithContext } from "../../../keyingProjectionVerification/error";
import type { UnwrapSecretKey } from "../../../shared/unwrapSecretKeys";
import type { ExecSql } from "../../../sqlite/sqlSchema";
import {
  assertContainerKekPathCurrent,
  assertDocumentKekPathsCurrent,
} from "../containerKek/containerKekCurrency";
import { unwrapContainerKekPathWithHistoryFailures } from "../containerKek/containerKekPath";
import { ContainerKekHistoryUnavailableError } from "../containerKek/containerKekPathHistory";
import { verifyContainerKekPathProjection } from "../containerKek/containerKekPathVerification";
import { assertContainerKeyPublicKeyMatchesSecret } from "../containerKek/containerKekWrapping";
import {
  type DocumentDekLogApi,
  recoverDocumentContentKeysForRotation,
  sealRotatedDocumentContentKeyBundleArtifacts,
} from "../documentDek";
import {
  assertEqualBytes,
  normalizeDocumentKekTargetResponse,
  sortDocumentTargets,
  targetEnvelopeReference,
} from "../readers";
import { assertDocumentContentKeyCommitment } from "../sync/contentKeyCommitment";
import type { DocumentCreateAuthor } from "../types";
import {
  authorizingContainerPathRefs,
  deriveDocumentTargetWithPublicKeyFromProjection,
  describeProjectionTargetKek,
  readLinkedContainerIdsFromDocumentManifest,
  verifiedDocumentWrapTargets,
} from "./projectionTargets";
import type { ProjectionVerificationOptions } from "./projectionVerificationOptions";
import { projectionVerificationOptions } from "./projectionVerificationOptions";

export async function wrapDocumentContentKeyForCreate(
  input: {
    contentKey: Uint8Array;
    contentKeyEpoch: number;
    documentId: string;
    execSql?: ExecSql | undefined;
    knownContainerKeks?: ReadonlyMap<string, Uint8Array> | undefined;
    persistVerificationCheckpoints?: boolean | undefined;
    projection: ContainerWriterProjectionResponse;
    secretKey: UnwrapSecretKey;
  } & ProjectionVerificationOptions,
): Promise<DocumentContentKeyTargetEnvelope[]> {
  assertContainerKekPathCurrent(input.projection.containerKeks);
  await verifyContainerKekPathProjection({
    execSql: input.execSql,
    knownContainerKeks: input.knownContainerKeks,
    persistVerificationCheckpoints: input.persistVerificationCheckpoints,
    projection: input.projection,
    secretKey: input.secretKey,
    ...projectionVerificationOptions(input),
  });
  const target = deriveDocumentTargetWithPublicKeyFromProjection(
    input.projection,
  );
  await assertContainerKeyPublicKeyMatchesSecret({
    containerId: target.containerId,
    containerKeyPublicKey: target.containerKeyPublicKey,
    keyMaterial: input.knownContainerKeks?.get(target.containerKeyEpochId),
  });
  const wrapped = await wrapContentKeyToContainerPublicKey({
    binding: {
      kind: "Document",
      objectId: input.documentId,
      contentKeyEpoch: input.contentKeyEpoch,
      containerId: target.containerId,
      containerKeyEpochId: target.containerKeyEpochId,
    },
    containerKeyPublicKey: target.containerKeyPublicKey,
    contentKey: input.contentKey,
  });

  return [
    {
      containerId: target.containerId,
      containerManifestHash: target.containerManifestHash,
      containerKeyEpochId: target.containerKeyEpochId,
      containerKeyEpoch: target.containerKeyEpoch,
      ...wrapped,
    },
  ];
}

export async function unwrapContentKeyTargetForKind(input: {
  containerKek: Uint8Array;
  /** The content-key epoch of the bundle the envelope was served in. */
  contentKeyEpoch: number;
  /** Wraps a decode or decrypt failure with this message. */
  decryptErrorMessage?: string | undefined;
  envelope: {
    containerId: string;
    containerKeyEpochId: string;
    wrappedKey: string;
    wrappingMetadata?: unknown;
  };
  kind: ContentKeyEnvelopeKind;
  /** The document or blob the caller is reading, never read from the bundle. */
  objectId: string;
}): Promise<Uint8Array> {
  // Reading, not submitting: the suite still binds the envelope to its object
  // kind, but an unrecognized extra metadata key is ignored rather than making
  // an otherwise decryptable envelope permanently unreadable. The KEM shared
  // secret + HKDF + AEAD tag authenticates the recovered key against the exact
  // object, content-key epoch, target, and container public key fingerprint.
  try {
    return await unwrapContentKeyFromContainerKek({
      binding: {
        kind: input.kind,
        objectId: input.objectId,
        contentKeyEpoch: input.contentKeyEpoch,
        containerId: input.envelope.containerId,
        containerKeyEpochId: input.envelope.containerKeyEpochId,
      },
      containerKek: input.containerKek,
      envelope: input.envelope,
      origin: "stored",
    });
  } catch (error) {
    if (!input.decryptErrorMessage) throw error;
    // Keep the structural diagnostic; the wrapper only adds which target it
    // was, which the decoder cannot know.
    const detail =
      error instanceof ContentKeyEnvelopeError ? `: ${error.message}` : "";
    throw new Error(`${input.decryptErrorMessage}${detail}`, { cause: error });
  }
}

export async function unwrapDocumentContentKeyTarget(input: {
  containerKek: Uint8Array;
  contentKeyEpoch: number;
  documentId: string;
  envelope: DocumentContentKeyTargetEnvelope;
}): Promise<Uint8Array> {
  return unwrapContentKeyTargetForKind({
    containerKek: input.containerKek,
    contentKeyEpoch: input.contentKeyEpoch,
    decryptErrorMessage: `Document content-key target for container ${input.envelope.containerId} at epoch ${input.envelope.containerKeyEpochId} could not be unwrapped`,
    envelope: input.envelope,
    kind: "Document",
    objectId: input.documentId,
  });
}

interface CollectedContainerKeks {
  readonly keksByEpochId: ReadonlyMap<string, Uint8Array>;
  readonly predecessorFailuresByEpochId: ReadonlyMap<string, Error>;
  readonly unattributedPredecessorFailuresByContainerId: ReadonlyMap<
    string,
    Error
  >;
}

export class DocumentHistoryUnavailableError extends Error {
  constructor(readonly historyCause: unknown) {
    super(
      historyCause instanceof Error
        ? historyCause.message
        : "Document history key is unavailable",
    );
    this.name = "DocumentHistoryUnavailableError";
  }
}

/** No verified target or predecessor path can supply this content key. */
export class DocumentContentKeyUnavailableError extends Error {
  constructor() {
    super("Document content key could not be unwrapped");
    this.name = "DocumentContentKeyUnavailableError";
  }
}

function preferredPredecessorFailure(
  failures: readonly Error[],
): Error | undefined {
  return (
    failures.find(
      (failure) => !(failure instanceof ContainerKekHistoryUnavailableError),
    ) ?? failures[0]
  );
}

function recordPreferredPredecessorFailure(
  failures: Map<string, Error>,
  key: string,
  failure: Error,
): void {
  const existing = failures.get(key);
  const preferred = preferredPredecessorFailure(
    existing ? [existing, failure] : [failure],
  );
  if (preferred) failures.set(key, preferred);
}

export async function collectContainerKeksForDocumentSync(
  input: {
    execSql?: ExecSql | undefined;
    persistVerificationCheckpoints?: boolean | undefined;
    principalPolicyCache?: PrincipalPolicyCache | undefined;
    secretKey: UnwrapSecretKey;
    verifiedByHash?: Map<string, VerifiedContainerAccessManifest> | undefined;
    writerProjection: DocumentWriterProjectionResponse;
  } & ProjectionVerificationOptions,
): Promise<CollectedContainerKeks> {
  const keksByEpochId = new Map<string, Uint8Array>();
  const predecessorFailuresByEpochId = new Map<string, Error>();
  const unattributedPredecessorFailuresByContainerId = new Map<string, Error>();

  for (const projection of documentContainerProjections(
    input.writerProjection,
  )) {
    let projectionKeks: Awaited<
      ReturnType<typeof unwrapContainerKekPathWithHistoryFailures>
    >;
    try {
      projectionKeks = await unwrapContainerKekPathWithHistoryFailures({
        execSql: input.execSql,
        knownContainerKeks: keksByEpochId,
        persistVerificationCheckpoints: input.persistVerificationCheckpoints,
        principalPolicyCache: input.principalPolicyCache,
        projection,
        secretKey: input.secretKey,
        verifiedByHash: input.verifiedByHash,
        ...projectionVerificationOptions(input),
      });
    } catch (error) {
      throwKeyingVerificationErrorWithContext(
        error,
        `Document authorizing container KEK path could not be unwrapped for ${describeProjectionTargetKek(projection)}`,
      );
    }
    for (const [
      containerKeyEpochId,
      failure,
    ] of projectionKeks.predecessorFailuresByEpochId) {
      recordPreferredPredecessorFailure(
        predecessorFailuresByEpochId,
        containerKeyEpochId,
        failure,
      );
    }
    for (const [
      containerId,
      failure,
    ] of projectionKeks.unattributedPredecessorFailuresByContainerId) {
      recordPreferredPredecessorFailure(
        unattributedPredecessorFailuresByContainerId,
        containerId,
        failure,
      );
    }
    for (const [
      containerKeyEpochId,
      keyMaterial,
    ] of projectionKeks.keksByEpochId) {
      const existing = keksByEpochId.get(containerKeyEpochId);
      if (existing) {
        assertEqualBytes(
          existing,
          keyMaterial,
          "Document writer projection contains conflicting container KEKs",
        );
        continue;
      }
      keksByEpochId.set(containerKeyEpochId, keyMaterial);
    }
  }

  return {
    keksByEpochId,
    predecessorFailuresByEpochId,
    unattributedPredecessorFailuresByContainerId,
  };
}

export async function unwrapDocumentContentKeyFromBundle(
  bundle: DocumentContentKeyBundleResponse,
  /** The document being read; its wraps must be sealed to it. */
  documentId: string,
  containerKeksByEpochId: ReadonlyMap<string, Uint8Array>,
  predecessorFailuresByEpochId: ReadonlyMap<string, Error> = new Map(),
  unattributedPredecessorFailuresByContainerId: ReadonlyMap<
    string,
    Error
  > = new Map(),
): Promise<Uint8Array> {
  const canonicalTargetHash = await computeDocumentContentKeyTargetHash(
    sortDocumentTargets(bundle.targets.map(targetEnvelopeReference)),
  );
  if (canonicalTargetHash !== bundle.targetHash) {
    throw new Error("Document content-key bundle target hash is not canonical");
  }
  if (bundle.documentId !== documentId) {
    throw new Error("Document content-key bundle names another document");
  }
  let contentKey: Uint8Array | null = null;
  const predecessorFailures: Error[] = [];

  for (const envelope of bundle.targets) {
    const containerKek = containerKeksByEpochId.get(
      envelope.containerKeyEpochId,
    );
    if (!containerKek) {
      const predecessorFailure =
        predecessorFailuresByEpochId.get(envelope.containerKeyEpochId) ??
        unattributedPredecessorFailuresByContainerId.get(envelope.containerId);
      if (predecessorFailure) predecessorFailures.push(predecessorFailure);
      continue;
    }
    const unwrapped = await unwrapDocumentContentKeyTarget({
      containerKek,
      contentKeyEpoch: bundle.contentKeyEpoch,
      documentId,
      envelope,
    });
    if (contentKey) {
      assertEqualBytes(
        contentKey,
        unwrapped,
        "Document content-key targets unwrap to conflicting keys",
      );
      continue;
    }
    contentKey = unwrapped;
  }

  if (!contentKey) {
    const predecessorFailure = preferredPredecessorFailure(predecessorFailures);
    if (predecessorFailure !== undefined) {
      throw new DocumentHistoryUnavailableError(predecessorFailure);
    }
    throw new DocumentContentKeyUnavailableError();
  }
  if (contentKey.byteLength !== 32) {
    throw new Error("Document content key must be 32 bytes");
  }
  // Every reader and writer of the epoch must hold the key its opener
  // committed to, so a failure to decrypt under it is the writer's alone.
  await assertDocumentContentKeyCommitment({
    contentKey,
    contentKeyCommitment: bundle.contentKeyCommitment,
    contentKeyEpoch: bundle.contentKeyEpoch,
    documentId,
  });

  return contentKey;
}

export async function unwrapDocumentContentKeyFromWriterProjection(
  input: {
    execSql?: ExecSql | undefined;
    principalPolicyCache?: PrincipalPolicyCache | undefined;
    secretKey: UnwrapSecretKey;
    verifiedByHash?: Map<string, VerifiedContainerAccessManifest> | undefined;
    writerProjection: DocumentWriterProjectionResponse;
  } & ProjectionVerificationOptions,
): Promise<Uint8Array> {
  const collectedKeks = await collectContainerKeksForDocumentSync(input);

  return unwrapDocumentContentKeyFromBundle(
    input.writerProjection.contentKeyBundle,
    input.writerProjection.documentId,
    collectedKeks.keksByEpochId,
    collectedKeks.predecessorFailuresByEpochId,
    collectedKeks.unattributedPredecessorFailuresByContainerId,
  );
}

/**
 * Builds the healing bundle for a stale content-key bundle: wraps a FRESH
 * content key to the projection's CURRENT KEK targets at the next
 * content-key epoch using each linked container's verified ML-KEM-1024 public
 * key (`containerKeyPublicKey`) from `authorizingContainerPaths` or
 * `linkedContainerPublicPaths` (#3588 Option 2B), and seals its predecessor
 * bridge, DEK keyring, and ML-DSA-87 writer-signed bundle (#3588 Option C1).
 */
export async function buildRotatedDocumentContentKeyBundle(input: {
  author: DocumentCreateAuthor;
  contentKey: Uint8Array;
  dekLogApi?: DocumentDekLogApi | undefined;
  knownContainerKeks?: ReadonlyMap<string, Uint8Array> | undefined;
  organizationId: string;
  priorContentKey: Uint8Array;
  resolveUserKey?: ProjectionUserKeyResolver | undefined;
  signedAt: string;
  trustedLocalProjection?: boolean | undefined;
  writerAuthorization?: DocumentWriterProjectionAuthorization | undefined;
  writerProjection: DocumentWriterProjectionResponse;
}): Promise<DocumentContentKeyBundleResponse> {
  assertDocumentKekPathsCurrent(input.writerProjection);
  const { contentKeyBundle, documentKekTargets } = input.writerProjection;
  // The server list names the linked containers; each envelope's epoch and
  // wrapping public key come from the verified current head for that container.
  const targets = verifiedDocumentWrapTargets({
    linkedContainerIds: readLinkedContainerIdsFromDocumentManifest(
      input.writerProjection,
    ),
    serverTargets: normalizeDocumentKekTargetResponse(documentKekTargets),
    writerProjection: input.writerProjection,
  });
  const envelopes: DocumentContentKeyBundleResponse["targets"] = [];
  const contentKeyEpoch = contentKeyBundle.contentKeyEpoch + 1;

  for (const target of targets) {
    await assertContainerKeyPublicKeyMatchesSecret({
      containerId: target.containerId,
      containerKeyPublicKey: target.containerKeyPublicKey,
      keyMaterial: input.knownContainerKeks?.get(target.containerKeyEpochId),
    });
    const wrapped = await wrapContentKeyToContainerPublicKey({
      binding: {
        kind: "Document",
        objectId: contentKeyBundle.documentId,
        contentKeyEpoch,
        containerId: target.containerId,
        containerKeyEpochId: target.containerKeyEpochId,
      },
      containerKeyPublicKey: target.containerKeyPublicKey,
      contentKey: input.contentKey,
    });
    envelopes.push({
      containerId: target.containerId,
      containerManifestHash: target.containerManifestHash,
      containerKeyEpochId: target.containerKeyEpochId,
      containerKeyEpoch: target.containerKeyEpoch,
      ...wrapped,
    });
  }

  const priorEntries = await recoverDocumentContentKeysForRotation({
    apiClient: input.dekLogApi,
    containerKeksByEpochId: input.knownContainerKeks ?? new Map(),
    currentBundle: contentKeyBundle,
    currentContentKey: input.priorContentKey,
    documentId: contentKeyBundle.documentId,
    resolveUserKey: input.resolveUserKey,
    trustedLocalProjection: input.trustedLocalProjection,
    writerAuthorization: input.writerAuthorization,
  });
  const sealed = await sealRotatedDocumentContentKeyBundleArtifacts({
    author: input.author,
    authorizingManifestHashes: authorizingContainerPathRefs(
      input.writerProjection,
    ).flatMap((path) => path.map((ref) => ref.manifestHash)),
    documentId: contentKeyBundle.documentId,
    linkSetManifestHash: documentKekTargets.linkSetManifestHash,
    openingContainerManifestHashes: targets.map(
      (target) => target.containerManifestHash,
    ),
    organizationId: input.organizationId,
    priorEntries,
    signedAt: input.signedAt,
    successorContentKey: input.contentKey,
    successorEpoch: contentKeyEpoch,
  });

  return {
    contentKeyCommitment: sealed.contentKeyCommitment,
    contentKeyEpoch,
    documentId: contentKeyBundle.documentId,
    linkSetManifestHash: documentKekTargets.linkSetManifestHash,
    predecessorBridge: sealed.predecessorBridge,
    sealedKeyring: sealed.sealedKeyring,
    signedBundle: {
      ...sealed.signedBundle,
      authorizingManifestHashes: [
        ...sealed.signedBundle.authorizingManifestHashes,
      ],
      openingContainerManifestHashes: [
        ...sealed.signedBundle.openingContainerManifestHashes,
      ],
    },
    targetHash: documentKekTargets.documentKeyTargetHash,
    targets: envelopes,
  };
}
