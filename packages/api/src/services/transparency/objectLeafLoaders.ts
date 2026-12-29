import type { ApiDatabase } from "@tearleads/api-shared/postgres";
import {
  accessEvents,
  documentContentKeyEpochs,
  organizations,
  principalStates,
  userDeviceStates,
  userRootIdentityPops,
} from "@tearleads/api-shared/schema";
import { and, eq, inArray, or } from "drizzle-orm";
import type { CanonicalTransparencyLeaf } from "../../workflows/transparency/leafTypes";
import { TransparencyProofServiceError } from "./proofAttachment";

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

/**
 * Loads `document_content_key_bundle` leaves from `document_content_key_epochs`
 * using the immutable `signedBundle.linkSetManifestHash` and `organizationId`
 * (never the mutable `link_set_manifest_hash` column updated on same-epoch
 * carries), resolving `prevHash` from epoch `E - 1`'s `bundleHash`.
 */
export async function loadDocumentContentKeyBundleLeaves(
  db: ApiDatabase,
  refs: readonly DocumentContentKeyEpochRef[],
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
  const leaves: CanonicalTransparencyLeaf[] = [];
  for (const ref of uniqueRefs) {
    const row = rowByKey.get(dekRefKey(ref));
    if (!row) {
      throw new TransparencyProofServiceError(
        "Required document content-key bundle is unavailable for transparency proof",
        409,
      );
    }
    let prevHash: string | null = null;
    if (row.contentKeyEpoch > 1) {
      const prior = rowByKey.get(
        dekRefKey({
          contentKeyEpoch: row.contentKeyEpoch - 1,
          documentId: row.documentId,
        }),
      );
      if (!prior) {
        throw new TransparencyProofServiceError(
          "Previous document content-key epoch is unavailable for transparency proof",
          409,
        );
      }
      prevHash = prior.bundleHash;
    }
    leaves.push({
      bundleHash: row.bundleHash,
      contentKeyCommitment: row.contentKeyCommitment,
      contentKeyEpoch: row.contentKeyEpoch,
      documentId: row.documentId,
      leafKind: "document_content_key_bundle",
      linkSetManifestHash: row.signedBundle.linkSetManifestHash,
      organizationId: row.signedBundle.organizationId,
      prevHash,
    });
  }
  return leaves;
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
      .select({
        keyEpoch: userDeviceStates.keyEpoch,
        prevStateHash: userDeviceStates.prevStateHash,
        stateHash: userDeviceStates.stateHash,
        userEncryptionKeyFingerprint:
          userDeviceStates.userEncryptionKeyFingerprint,
        userId: userDeviceStates.userId,
        version: userDeviceStates.version,
      })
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
    {
      deviceStateVersion: device.version,
      keyEpoch: device.keyEpoch,
      leafKind: "user_device_state_head",
      prevHash: device.prevStateHash,
      stateHash: device.stateHash,
      userEncryptionKeyFingerprint: device.userEncryptionKeyFingerprint,
      userId: device.userId,
    },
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
    .select({
      keyEpoch: principalStates.keyEpoch,
      keyFingerprint: principalStates.keyFingerprint,
      prevStateHash: principalStates.prevStateHash,
      principalId: principalStates.principalId,
      principalType: principalStates.principalType,
      stateHash: principalStates.stateHash,
      version: principalStates.version,
    })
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
  return rows.map((row) => ({
    keyEpoch: row.keyEpoch,
    keyFingerprint: row.keyFingerprint,
    leafKind: "principal_policy_head" as const,
    organizationId,
    policyVersion: row.version,
    prevHash: row.prevStateHash,
    principalId: row.principalId,
    principalType: row.principalType,
    stateHash: row.stateHash,
  }));
}

export async function loadContainerDeletePurgeLeaves(
  db: ApiDatabase,
  deletions: readonly {
    readonly containerId: string;
    readonly organizationId: string;
    readonly prevHash: string;
  }[],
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
  return deletions.map((entry) => {
    const eventHash = eventHashByContainerId.get(entry.containerId);
    if (!eventHash) {
      throw new TransparencyProofServiceError(
        "Required container deletion event is unavailable for transparency proof",
        409,
      );
    }
    return {
      eventHash,
      leafKind: "purge_proof" as const,
      objectId: entry.containerId,
      objectKind: "container" as const,
      organizationId: entry.organizationId,
      prevHash: entry.prevHash,
      sourceContainerId: null,
    };
  });
}
