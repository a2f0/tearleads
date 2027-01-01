import type { ApiDatabase } from "@tearleads/api-shared/postgres";
import {
  accessEvents,
  documentContentKeyEpochs,
  organizations,
  principalStates,
  userDeviceStates,
  userRootIdentityPops,
} from "@tearleads/api-shared/schema";
import type { ProjectionPolicyEvidenceWireResponse } from "@tearleads/validators/response";
import { and, eq, inArray, or } from "drizzle-orm";
import { reportBackgroundFailure } from "../../diagnostics/reportBackgroundFailure";
import type { CanonicalTransparencyLeaf } from "../../workflows/transparency/leafTypes";
import { prepareCanonicalTransparencyLeaf } from "../../workflows/transparency/leafValidate";
import {
  resolveCommittedTransparencyLeafHashes,
  resolveTransparencySigningKey,
  type TransparencyDrainGuard,
} from "../../workflows/transparency/proofEnvelope";
import type { ApiServiceRuntime } from "../runtime";
import {
  missingTransparencyLeafOrThrow,
  principalPolicyTransparencyLeaf,
  rethrowTransparencyLogError,
  TransparencyProofServiceError,
  userDeviceStateTransparencyLeaf,
} from "./proofAttachment";
import {
  PRINCIPAL_STATE_LEAF_COLUMNS,
  type PrincipalPolicyTransparencyRef,
  principalRefKey,
  queryPrincipalStateRowsByRef,
  USER_DEVICE_STATE_LEAF_COLUMNS,
} from "./proofHelpers";

export interface DocumentContentKeyEpochRef {
  readonly contentKeyEpoch: number;
  readonly documentId: string;
}

export function dekRefKey(ref: DocumentContentKeyEpochRef): string {
  return `${ref.documentId}:${ref.contentKeyEpoch}`;
}

export function uniqueOrderedStrings(values: readonly string[]): string[] {
  return [...new Set(values)];
}

function resolveDocumentDekLeaf(
  ref: DocumentContentKeyEpochRef,
  rowByKey: ReadonlyMap<
    string,
    {
      readonly bundleHash: string;
      readonly contentKeyCommitment: string;
      readonly contentKeyEpoch: number;
      readonly documentId: string;
      readonly signedBundle: {
        readonly linkSetManifestHash: string;
        readonly organizationId: string;
      };
    }
  >,
  allowMissing: boolean,
): CanonicalTransparencyLeaf | null {
  const row = rowByKey.get(dekRefKey(ref));
  if (!row) {
    return missingTransparencyLeafOrThrow(
      allowMissing,
      "Required document content-key bundle is unavailable for transparency proof",
    );
  }
  const prior =
    row.contentKeyEpoch > 1
      ? rowByKey.get(
          dekRefKey({
            contentKeyEpoch: row.contentKeyEpoch - 1,
            documentId: row.documentId,
          }),
        )
      : undefined;
  if (row.contentKeyEpoch > 1 && !prior) {
    return missingTransparencyLeafOrThrow(
      allowMissing,
      "Previous document content-key epoch is unavailable for transparency proof",
    );
  }
  return {
    bundleHash: row.bundleHash,
    contentKeyCommitment: row.contentKeyCommitment,
    contentKeyEpoch: row.contentKeyEpoch,
    documentId: row.documentId,
    leafKind: "document_content_key_bundle",
    linkSetManifestHash: row.signedBundle.linkSetManifestHash,
    organizationId: row.signedBundle.organizationId,
    prevHash: prior?.bundleHash ?? null,
  };
}

/**
 * Loads `document_content_key_bundle` leaves from `document_content_key_epochs`
 * using the immutable `signedBundle.linkSetManifestHash` and `organizationId`
 * (never the mutable `link_set_manifest_hash` column updated on same-epoch
 * carries), resolving `prevHash` from epoch `E - 1`'s `bundleHash`.
 */
export async function loadDocumentContentKeyBundleLeaves(
  db: ApiDatabase,
  refs: readonly DocumentContentKeyEpochRef[],
  options: { readonly allowMissing?: boolean | undefined } = {},
): Promise<CanonicalTransparencyLeaf[]> {
  const uniqueRefs = [
    ...new Map(refs.map((ref) => [dekRefKey(ref), ref])).values(),
  ];
  if (uniqueRefs.length === 0) {
    return [];
  }
  const documentIds = uniqueOrderedStrings(
    uniqueRefs.map((ref) => ref.documentId),
  );
  const queryEpochs = [
    ...new Set(
      uniqueRefs.flatMap((ref) =>
        ref.contentKeyEpoch > 1
          ? [ref.contentKeyEpoch, ref.contentKeyEpoch - 1]
          : [ref.contentKeyEpoch],
      ),
    ),
  ];
  const rows = await db
    .select({
      bundleHash: documentContentKeyEpochs.bundleHash,
      contentKeyCommitment: documentContentKeyEpochs.contentKeyCommitment,
      contentKeyEpoch: documentContentKeyEpochs.contentKeyEpoch,
      documentId: documentContentKeyEpochs.documentId,
      signedBundle: documentContentKeyEpochs.signedBundle,
    })
    .from(documentContentKeyEpochs)
    .where(
      and(
        inArray(documentContentKeyEpochs.documentId, documentIds),
        inArray(documentContentKeyEpochs.contentKeyEpoch, queryEpochs),
      ),
    );
  const rowByKey = new Map(rows.map((row) => [dekRefKey(row), row]));
  const allowMissing = options.allowMissing ?? false;
  return uniqueRefs.flatMap((ref) => {
    const leaf = resolveDocumentDekLeaf(ref, rowByKey, allowMissing);
    return leaf ? [leaf] : [];
  });
}

/**
 * Loads `previousBundleHash` (epoch `E - 1`'s `bundleHash`, or `null` at epoch 1)
 * keyed by `dekRefKey(ref)` so oversized pull batches can supply predecessor
 * digests for overflow DEK bundles verified via `/proofs/inclusion`.
 */
export async function loadDocumentContentKeyPreviousHashes(
  db: ApiDatabase,
  refs: readonly DocumentContentKeyEpochRef[],
): Promise<ReadonlyMap<string, string | null>> {
  const uniqueRefs = [
    ...new Map(refs.map((ref) => [dekRefKey(ref), ref])).values(),
  ];
  const prevRefs = uniqueRefs.filter((ref) => ref.contentKeyEpoch > 1);
  const result = new Map<string, string | null>();
  for (const ref of uniqueRefs) {
    if (ref.contentKeyEpoch === 1) result.set(dekRefKey(ref), null);
  }
  if (prevRefs.length === 0) return result;
  const documentIds = uniqueOrderedStrings(
    prevRefs.map((ref) => ref.documentId),
  );
  const prevEpochs = [
    ...new Set(prevRefs.map((ref) => ref.contentKeyEpoch - 1)),
  ];
  const rows = await db
    .select({
      bundleHash: documentContentKeyEpochs.bundleHash,
      contentKeyEpoch: documentContentKeyEpochs.contentKeyEpoch,
      documentId: documentContentKeyEpochs.documentId,
    })
    .from(documentContentKeyEpochs)
    .where(
      and(
        inArray(documentContentKeyEpochs.documentId, documentIds),
        inArray(documentContentKeyEpochs.contentKeyEpoch, prevEpochs),
      ),
    );
  const priorHashByKey = new Map(
    rows.map((row) => [dekRefKey(row), row.bundleHash]),
  );
  for (const ref of prevRefs) {
    const prevHash = priorHashByKey.get(
      dekRefKey({
        contentKeyEpoch: ref.contentKeyEpoch - 1,
        documentId: ref.documentId,
      }),
    );
    if (prevHash !== undefined) result.set(dekRefKey(ref), prevHash);
  }
  return result;
}

export async function loadRegistrationUserLeaves(
  db: ApiDatabase,
  userId: string,
): Promise<CanonicalTransparencyLeaf[]> {
  const [[pop], [device]] = await Promise.all([
    db
      .select({
        identityBundleFingerprint:
          userRootIdentityPops.identityBundleFingerprint,
        rootRecoveryKeyFingerprint:
          userRootIdentityPops.rootRecoveryKeyFingerprint,
        rootSigningKeyFingerprint:
          userRootIdentityPops.rootSigningKeyFingerprint,
        statementHash: userRootIdentityPops.statementHash,
        userId: userRootIdentityPops.userId,
      })
      .from(userRootIdentityPops)
      .where(eq(userRootIdentityPops.userId, userId))
      .limit(1),
    db
      .select(USER_DEVICE_STATE_LEAF_COLUMNS)
      .from(userDeviceStates)
      .where(
        and(
          eq(userDeviceStates.userId, userId),
          eq(userDeviceStates.version, 1),
        ),
      )
      .limit(1),
  ]);
  if (!pop || !device) {
    throw new TransparencyProofServiceError(
      "Required user registration state is unavailable for transparency proof",
      409,
    );
  }
  return [
    {
      identityBundleFingerprint: pop.identityBundleFingerprint,
      leafKind: "root_identity_pop",
      rootRecoveryKeyFingerprint: pop.rootRecoveryKeyFingerprint,
      rootSigningKeyFingerprint: pop.rootSigningKeyFingerprint,
      statementHash: pop.statementHash,
      userId: pop.userId,
    },
    userDeviceStateTransparencyLeaf(device),
  ];
}

export async function loadGenesisOrganizationPolicyLeaves(
  db: ApiDatabase,
  organizationId: string,
): Promise<CanonicalTransparencyLeaf[]> {
  const [org] = await db
    .select({
      adminGroupId: organizations.adminGroupId,
      memberGroupId: organizations.memberGroupId,
    })
    .from(organizations)
    .where(eq(organizations.id, organizationId))
    .limit(1);
  if (!org) {
    throw new TransparencyProofServiceError(
      "Required provisioned organization is unavailable for transparency proof",
      409,
    );
  }
  const rows = await db
    .select(PRINCIPAL_STATE_LEAF_COLUMNS)
    .from(principalStates)
    .where(
      and(
        eq(principalStates.version, 1),
        or(
          and(
            eq(principalStates.principalType, "organization"),
            eq(principalStates.principalId, organizationId),
          ),
          and(
            eq(principalStates.principalType, "group"),
            inArray(principalStates.principalId, [
              org.adminGroupId,
              org.memberGroupId,
            ]),
          ),
        ),
      ),
    );
  if (rows.length < 3) {
    throw new TransparencyProofServiceError(
      "Required genesis principal policies are unavailable for transparency proof",
      409,
    );
  }
  return rows.map((row) =>
    principalPolicyTransparencyLeaf(organizationId, row),
  );
}

async function loadPrincipalPolicyPrevStateHashes(
  db: ApiDatabase,
  uniqueRefs: readonly PrincipalPolicyTransparencyRef[],
): Promise<Map<string, string | null>> {
  const prevByKey = new Map<string, string | null>();
  const rows = await queryPrincipalStateRowsByRef(uniqueRefs, (where) =>
    db
      .select({
        prevStateHash: principalStates.prevStateHash,
        principalId: principalStates.principalId,
        principalType: principalStates.principalType,
        stateHash: principalStates.stateHash,
      })
      .from(principalStates)
      .where(where),
  );
  for (const row of rows) {
    prevByKey.set(principalRefKey(row), row.prevStateHash);
  }
  return prevByKey;
}

function applyPrevStateHashesToEvidence<
  E extends ProjectionPolicyEvidenceWireResponse,
>(evidence: E, prevByKey: ReadonlyMap<string, string | null>): E {
  const withPrev = <
    T extends { readonly head: PrincipalPolicyTransparencyRef },
  >(
    source: T,
  ): T => {
    const prev = prevByKey.get(principalRefKey(source.head));
    return prev === undefined ? source : { ...source, previousStateHash: prev };
  };
  return {
    ...evidence,
    groups: evidence.groups.map(withPrev),
    organization: evidence.organization
      ? withPrev(evidence.organization)
      : null,
    organizationPayloads: evidence.organizationPayloads.map((entry) => {
      const prev = prevByKey.get(principalRefKey(entry.reference));
      return prev === undefined ? entry : { ...entry, previousStateHash: prev };
    }),
  };
}

export async function attachOverflowPolicyEvidencePrevStateHashes<
  E extends ProjectionPolicyEvidenceWireResponse,
>(
  db: ApiDatabase,
  evidence: E,
  overflowRefs: readonly PrincipalPolicyTransparencyRef[],
): Promise<E> {
  if (overflowRefs.length === 0) return evidence;
  const prevByKey = await loadPrincipalPolicyPrevStateHashes(db, overflowRefs);
  return applyPrevStateHashesToEvidence(evidence, prevByKey);
}

export async function attachOverflowPolicyEvidenceByOrgPrevStateHashes(
  db: ApiDatabase,
  byOrg: Readonly<Record<string, ProjectionPolicyEvidenceWireResponse>>,
  overflowRefs: readonly PrincipalPolicyTransparencyRef[],
): Promise<Record<string, ProjectionPolicyEvidenceWireResponse>> {
  if (overflowRefs.length === 0) return { ...byOrg };
  const prevByKey = await loadPrincipalPolicyPrevStateHashes(db, overflowRefs);
  const out: Record<string, ProjectionPolicyEvidenceWireResponse> = {};
  for (const [orgId, evidence] of Object.entries(byOrg)) {
    out[orgId] = applyPrevStateHashesToEvidence(evidence, prevByKey);
  }
  return out;
}

export async function loadContainerDeletePurgeLeaves(
  db: ApiDatabase,
  deletions: readonly {
    readonly containerId: string;
    readonly organizationId: string;
    readonly prevHash: string;
  }[],
  options: { readonly allowMissing?: boolean | undefined } = {},
): Promise<CanonicalTransparencyLeaf[]> {
  if (deletions.length === 0) {
    return [];
  }
  const containerIds = uniqueOrderedStrings(
    deletions.map((entry) => entry.containerId),
  );
  const rows = await db
    .select({
      eventHash: accessEvents.eventHash,
      objectId: accessEvents.objectId,
    })
    .from(accessEvents)
    .where(
      and(
        eq(accessEvents.objectKind, "container"),
        inArray(accessEvents.objectId, containerIds),
        eq(accessEvents.eventType, "container.delete"),
      ),
    );
  const eventHashByContainerId = new Map(
    rows.map((row) => [row.objectId, row.eventHash]),
  );
  const leaves: CanonicalTransparencyLeaf[] = [];
  for (const entry of deletions) {
    const eventHash = eventHashByContainerId.get(entry.containerId);
    if (!eventHash) {
      if (options.allowMissing) continue;
      throw new TransparencyProofServiceError(
        "Required container deletion event is unavailable for transparency proof",
        409,
      );
    }
    leaves.push({
      eventHash,
      leafKind: "purge_proof",
      objectId: entry.containerId,
      objectKind: "container",
      organizationId: entry.organizationId,
      prevHash: entry.prevHash,
      sourceContainerId: null,
    });
  }
  return leaves;
}

/**
 * Resolves committed leaf hashes in `logId` (draining pending leaves when a
 * signing key is configured) and normalizes `TransparencyLogError` (mapping
 * 404 to 503) into `TransparencyProofServiceError`.
 */
export async function resolveCommittedLeafHashesOrThrow(
  runtime: ApiServiceRuntime,
  logId: string,
  requiredLeafHashes: readonly string[],
  drainGuard?: TransparencyDrainGuard | undefined,
): Promise<ReadonlySet<string>> {
  try {
    return await resolveCommittedTransparencyLeafHashes({
      db: runtime.db,
      drainGuard,
      logId,
      reportFailure:
        runtime.reportTransparencyFailure ?? reportBackgroundFailure,
      requiredLeafHashes,
      signingKey: () =>
        resolveTransparencySigningKey(logId, runtime.transparencySigningKeys),
    });
  } catch (error) {
    rethrowTransparencyLogError(error);
  }
}

export async function filterCommittedPreparedLeaves<
  TEntry extends { readonly leaf: CanonicalTransparencyLeaf },
>(
  runtime: ApiServiceRuntime,
  logId: string,
  entries: readonly TEntry[],
  drainGuard?: TransparencyDrainGuard | undefined,
): Promise<TEntry[]> {
  if (entries.length === 0) return [];
  const prepared = await Promise.all(
    entries.map(async (entry) => ({
      entry,
      leafHash: (await prepareCanonicalTransparencyLeaf(entry.leaf)).leafHash,
    })),
  );
  const committedHashes = await resolveCommittedLeafHashesOrThrow(
    runtime,
    logId,
    prepared.map((item) => item.leafHash),
    drainGuard,
  );
  return prepared
    .filter((item) => committedHashes.has(item.leafHash))
    .map((item) => item.entry);
}
