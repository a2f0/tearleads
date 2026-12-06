import type { DatabaseSession } from "@tearleads/api-shared/postgres";
import {
  documentContentKeyEpochs,
  documentContentKeyTargets,
  documents,
} from "@tearleads/api-shared/schema";
import type {
  DocumentContentKeyKeyring,
  DocumentContentKeyPredecessorBridge,
  SignedDocumentContentKeyBundle,
} from "@tearleads/crypto";
import { DOCUMENT_SYNC_ERROR_CODES } from "@tearleads/validators/response";
import { and, eq, notExists, sql } from "drizzle-orm";
import type { ContentKeyStoreCarriedState } from "./contentKeyStoreTypes";
import {
  documentContentKeyTargetColumns,
  forgetLatestDocumentContentKeyEpochs,
  toStoredBundle,
} from "./documentContentKeyBundleReads";
import {
  assertCarriedEpochArtifactsMatchExisting,
  type DocumentContentKeySignerKeyResolver,
  type PreparedDocumentContentKeyEpoch,
  type PreparedNewDocumentContentKeyEpoch,
} from "./documentContentKeyBundleVerification";
import {
  DocumentContentKeyBundleError,
  type DocumentContentKeyTargetEnvelope,
  type StoredDocumentContentKeyBundle,
  targetEnvelopeEqual,
  targetEnvelopeMaterialEqual,
} from "./documentContentKeyTargets";
import type { DocumentKekTargetsRead } from "./documentKekTargets";

export interface StoreDocumentContentKeyBundleInput {
  /** Authenticated actor opening the epoch; bound to `signedBundle.signerUserId`. */
  readonly actorUserId?: string | undefined;
  /** Expected authorizing container path manifest hashes when opening an epoch. */
  readonly expectedAuthorizingManifestHashes?: readonly string[] | undefined;
  /**
   * The content-key commitment the submitter derived from the key it wraps.
   * It opens a new epoch; at an existing epoch it must equal the stored one.
   */
  readonly contentKeyCommitment: string;
  /**
   * What the caller's transaction already knows of the document's bundles;
   * `none` when absent.
   */
  readonly carried?:
    | ContentKeyStoreCarriedState<StoredDocumentContentKeyBundle>
    | undefined;
  readonly documentId: string;
  readonly contentKeyEpoch: number;
  /** Refuse rotation when the latest stored targets are still current (`document.link`). */
  readonly forbidRotationWhenTargetsCurrent?: boolean | undefined;
  readonly linkSetManifestHash: string;
  readonly predecessorBridge?:
    | DocumentContentKeyPredecessorBridge
    | null
    | undefined;
  /** Resolves the ML-DSA-87 signer public key for a newly opened epoch bundle. */
  readonly resolveSignerPublicKey?:
    | DocumentContentKeySignerKeyResolver
    | undefined;
  /** Targets this transaction resolved under its locks; see `assertDocumentKekTargetsCurrent`. */
  readonly resolvedTargets?: DocumentKekTargetsRead;
  readonly sealedKeyring?: DocumentContentKeyKeyring | null | undefined;
  readonly signedBundle?: SignedDocumentContentKeyBundle | undefined;
  readonly targetHash: string;
  readonly targets: readonly DocumentContentKeyTargetEnvelope[];
}

export function staleBundle(text: string) {
  return new DocumentContentKeyBundleError(
    text,
    409,
    DOCUMENT_SYNC_ERROR_CODES.stateStale,
  );
}

const epochConflictTarget = [
  documentContentKeyEpochs.documentId,
  documentContentKeyEpochs.contentKeyEpoch,
];

function requireNewEpochPreparation(
  preparation: PreparedDocumentContentKeyEpoch,
): PreparedNewDocumentContentKeyEpoch {
  if (preparation.kind === "carry") {
    throw staleBundle("Document content-key bundle conflict");
  }
  return preparation;
}

/** The inserted epoch row, or null when the document already has that epoch. */
export async function insertDocumentContentKeyEpochRow(
  input: StoreDocumentContentKeyBundleInput,
  executor: DatabaseSession,
  preparation: PreparedDocumentContentKeyEpoch,
) {
  const verified = requireNewEpochPreparation(preparation);
  forgetLatestDocumentContentKeyEpochs(executor);
  const [row] = await executor
    .insert(documentContentKeyEpochs)
    .values({
      documentId: input.documentId,
      contentKeyCommitment: input.contentKeyCommitment,
      contentKeyEpoch: input.contentKeyEpoch,
      linkSetManifestHash: input.linkSetManifestHash,
      targetHash: input.targetHash,
      predecessorBridge: verified.predecessorBridge,
      sealedKeyring: verified.sealedKeyring,
      signedBundle: verified.verifiedBundle.bundle,
      bundleHash: verified.verifiedBundle.bundleHash,
    })
    .onConflictDoNothing({ target: epochConflictTarget })
    .returning();
  return row ?? null;
}

/**
 * What the first-epoch insert selects for each column of
 * `document_content_key_epochs`. An insert from a select names no columns of
 * its own: Drizzle requires these keys to be the table's columns, in the
 * table's order, and refuses to build the statement otherwise, so a column
 * added to the table must be added here in the same place.
 */
export function firstDocumentContentKeyEpochSelection(
  input: StoreDocumentContentKeyBundleInput,
  preparation: PreparedNewDocumentContentKeyEpoch,
) {
  const serializedBundle = JSON.stringify(preparation.verifiedBundle.bundle);
  return {
    id: sql<string>`gen_random_uuid()`.as("id"),
    documentId: documents.id,
    contentKeyEpoch: sql<number>`${input.contentKeyEpoch}::integer`.as(
      "content_key_epoch",
    ),
    linkSetManifestHash: sql<string>`${input.linkSetManifestHash}::text`.as(
      "link_set_manifest_hash",
    ),
    targetHash: sql<string>`${input.targetHash}::text`.as("target_hash"),
    contentKeyCommitment: sql<string>`${input.contentKeyCommitment}::text`.as(
      "content_key_commitment",
    ),
    predecessorBridge:
      sql<DocumentContentKeyPredecessorBridge | null>`null::jsonb`.as(
        "predecessor_bridge",
      ),
    sealedKeyring: sql<DocumentContentKeyKeyring | null>`null::jsonb`.as(
      "sealed_keyring",
    ),
    signedBundle:
      sql<SignedDocumentContentKeyBundle>`${serializedBundle}::jsonb`.as(
        "signed_bundle",
      ),
    bundleHash: sql<string>`${preparation.verifiedBundle.bundleHash}::text`.as(
      "bundle_hash",
    ),
  };
}

/**
 * The first epoch row of a document, inserted only while the document has no
 * epoch row at any epoch; null otherwise. One statement decides both, so a
 * create that expects none needs no latest-epoch read, and a document that
 * holds any epoch after all is left to the ordinary path, which reads and
 * plans against what is stored. Selecting from the document's own row gives
 * the insert its one source row.
 */
export async function insertFirstDocumentContentKeyEpochRow(
  input: StoreDocumentContentKeyBundleInput,
  executor: DatabaseSession,
  preparation: PreparedDocumentContentKeyEpoch,
) {
  const verified = requireNewEpochPreparation(preparation);
  const epochs = documentContentKeyEpochs;
  forgetLatestDocumentContentKeyEpochs(executor);
  const [row] = await executor
    .insert(epochs)
    .select(
      executor
        .select(firstDocumentContentKeyEpochSelection(input, verified))
        .from(documents)
        .where(
          and(
            eq(documents.id, input.documentId),
            notExists(
              executor
                .select({ id: epochs.id })
                .from(epochs)
                .where(eq(epochs.documentId, documents.id)),
            ),
          ),
        ),
    )
    .onConflictDoNothing({ target: epochConflictTarget })
    .returning();
  return row ?? null;
}

/**
 * Inserts the targets. With `returnStored`, resolves to the rows the insert
 * stored (a target that already existed is not among them); otherwise to
 * null, returning nothing a caller would read back anyway.
 */
export async function insertDocumentContentKeyTargets(input: {
  readonly documentContentKeyEpochId: string;
  readonly executor: DatabaseSession;
  readonly returnStored?: boolean;
  readonly targets: readonly DocumentContentKeyTargetEnvelope[];
}): Promise<DocumentContentKeyTargetEnvelope[] | null> {
  if (input.targets.length === 0) {
    return input.returnStored ? [] : null;
  }

  const insert = input.executor
    .insert(documentContentKeyTargets)
    .values(
      input.targets.map((target) => ({
        documentContentKeyEpochId: input.documentContentKeyEpochId,
        containerId: target.containerId,
        containerManifestHash: target.containerManifestHash,
        containerKeyEpochId: target.containerKeyEpochId,
        containerKeyEpoch: target.containerKeyEpoch,
        wrappedKey: target.wrappedKey,
        wrappingMetadata: target.wrappingMetadata,
      })),
    )
    .onConflictDoNothing({
      target: [
        documentContentKeyTargets.documentContentKeyEpochId,
        documentContentKeyTargets.containerId,
      ],
    });
  if (!input.returnStored) {
    await insert;
    return null;
  }
  return insert.returning(documentContentKeyTargetColumns);
}

async function updateDocumentContentKeyTargets(input: {
  readonly documentContentKeyEpochId: string;
  readonly executor: DatabaseSession;
  readonly targets: readonly DocumentContentKeyTargetEnvelope[];
}): Promise<void> {
  for (const target of input.targets) {
    await input.executor
      .update(documentContentKeyTargets)
      .set({
        containerManifestHash: target.containerManifestHash,
        containerKeyEpochId: target.containerKeyEpochId,
        containerKeyEpoch: target.containerKeyEpoch,
        wrappedKey: target.wrappedKey,
        wrappingMetadata: target.wrappingMetadata,
      })
      .where(
        and(
          eq(
            documentContentKeyTargets.documentContentKeyEpochId,
            input.documentContentKeyEpochId,
          ),
          eq(documentContentKeyTargets.containerId, target.containerId),
        ),
      );
  }
}

export async function addDocumentContentKeyTargetsToExistingBundle(input: {
  readonly existingBundle: StoredDocumentContentKeyBundle;
  readonly nextBundle: StoreDocumentContentKeyBundleInput;
  readonly executor: DatabaseSession;
}): Promise<StoredDocumentContentKeyBundle> {
  await assertCarriedEpochArtifactsMatchExisting({
    existingBundle: input.existingBundle,
    onConflict: staleBundle,
    predecessorBridge: input.nextBundle.predecessorBridge,
    sealedKeyring: input.nextBundle.sealedKeyring,
    signedBundle: input.nextBundle.signedBundle,
  });
  const existingByContainerId = new Map(
    input.existingBundle.targets.map((target) => [target.containerId, target]),
  );
  const nextByContainerId = new Map(
    input.nextBundle.targets.map((target) => [target.containerId, target]),
  );

  for (const target of input.existingBundle.targets) {
    const nextTarget = nextByContainerId.get(target.containerId);
    if (!nextTarget || !targetEnvelopeMaterialEqual(target, nextTarget)) {
      // Coded stateStale: a concurrent writer's bundle already occupies this
      // epoch with different envelopes (e.g. two devices racing to heal a
      // stale bundle each submit their own fresh key). The loser refetches
      // the projection, sees the winner's committed state, and resubmits
      // against it — the client's stateStale retry path.
      throw staleBundle("Document content-key bundle conflict");
    }
  }

  const newTargets = input.nextBundle.targets.filter(
    (target) => !existingByContainerId.has(target.containerId),
  );
  const refreshedTargets = input.nextBundle.targets.filter((target) => {
    const existing = existingByContainerId.get(target.containerId);
    return existing !== undefined && !targetEnvelopeEqual(existing, target);
  });
  // The update returns the epoch row as stored; the target writes below do
  // not touch it, so it needs neither a load before nor a reload after.
  forgetLatestDocumentContentKeyEpochs(input.executor);
  const [epochRow] = await input.executor
    .update(documentContentKeyEpochs)
    .set({
      linkSetManifestHash: input.nextBundle.linkSetManifestHash,
      targetHash: input.nextBundle.targetHash,
    })
    .where(
      and(
        eq(documentContentKeyEpochs.documentId, input.nextBundle.documentId),
        eq(
          documentContentKeyEpochs.contentKeyEpoch,
          input.nextBundle.contentKeyEpoch,
        ),
      ),
    )
    .returning();
  if (!epochRow) {
    throw new DocumentContentKeyBundleError(
      "Failed to load document content-key epoch",
      409,
    );
  }
  await insertDocumentContentKeyTargets({
    documentContentKeyEpochId: epochRow.id,
    executor: input.executor,
    targets: newTargets,
  });
  await updateDocumentContentKeyTargets({
    documentContentKeyEpochId: epochRow.id,
    executor: input.executor,
    targets: refreshedTargets,
  });

  return toStoredBundle(epochRow, input.executor);
}

export async function refreshExistingBundleMetadata(input: {
  readonly existingBundle: StoredDocumentContentKeyBundle;
  readonly nextBundle: StoreDocumentContentKeyBundleInput;
  readonly executor: DatabaseSession;
}): Promise<StoredDocumentContentKeyBundle> {
  await assertCarriedEpochArtifactsMatchExisting({
    existingBundle: input.existingBundle,
    onConflict: staleBundle,
    predecessorBridge: input.nextBundle.predecessorBridge,
    sealedKeyring: input.nextBundle.sealedKeyring,
    signedBundle: input.nextBundle.signedBundle,
  });
  if (
    input.existingBundle.targetHash !== input.nextBundle.targetHash ||
    input.existingBundle.linkSetManifestHash !==
      input.nextBundle.linkSetManifestHash
  ) {
    forgetLatestDocumentContentKeyEpochs(input.executor);
    await input.executor
      .update(documentContentKeyEpochs)
      .set({
        linkSetManifestHash: input.nextBundle.linkSetManifestHash,
        targetHash: input.nextBundle.targetHash,
      })
      .where(
        and(
          eq(documentContentKeyEpochs.documentId, input.nextBundle.documentId),
          eq(
            documentContentKeyEpochs.contentKeyEpoch,
            input.nextBundle.contentKeyEpoch,
          ),
        ),
      );
  }

  return {
    ...input.existingBundle,
    linkSetManifestHash: input.nextBundle.linkSetManifestHash,
    targetHash: input.nextBundle.targetHash,
  };
}
