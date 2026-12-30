import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import type { DatabaseTransaction } from "@tearleads/api-shared/postgres";
import {
  accessManifestHeads,
  documentContentKeyEpochs,
  transparencyLogObjectTips,
  transparencyLogPendingLeaves,
} from "@tearleads/api-shared/schema";
import {
  serializeKeyingCanonicalJson,
  type VerifiedAttachmentBinding,
  type VerifiedAttachmentDetach,
  type VerifiedContainerAccessManifest,
  type VerifiedDocumentLinkSetManifest,
} from "@tearleads/crypto";
import type { VerifiedRootIdentityPop } from "@tearleads/crypto/transparency";
import { and, desc, eq } from "drizzle-orm";
import type { StoredDocumentContentKeyBundleWithTargets } from "../../access/write/documentContentKeyStore";
import type { StoredPrincipalState } from "../../access/write/principalStateStore";
import { readApiTransparencyLogId } from "../../apiTransparencyLogId";
import {
  type CanonicalTransparencyLeaf,
  TRANSPARENCY_LEAF_VERSION,
} from "./leafTypes";
import { enqueuePendingTransparencyLeaves } from "./pendingQueue";

const ATTACHMENT_SLOT_FRAME_PREFIX =
  '{"domain":"tearleads.keying.transparency-attachment-slot","payload":';

const activeTransparencyLogScope = new AsyncLocalStorage<string | null>();

/**
 * Runs `fn` with an explicit active transparency `logId` (or `null` to disable
 * write-path pending-leaf emission for the scope). Used by `routeApp` per
 * request runtime and by isolated parallel tests.
 */
export function withActiveTransparencyLogId<T>(
  logId: string | null,
  fn: () => T,
): T {
  return activeTransparencyLogScope.run(logId, fn);
}

/**
 * Resolves the active global transparency `logId` for the current async scope,
 * falling back to `TRANSPARENCY_ACTIVE_LOG_ID` when no explicit scope is bound.
 */
export function resolveActiveTransparencyLogId(): string | null {
  const scoped = activeTransparencyLogScope.getStore();
  if (scoped !== undefined) {
    return scoped;
  }
  return readApiTransparencyLogId();
}

/**
 * Computes the domain-separated 64-character lowercase hex `slotIdHash`
 * matching `tearleads-core::transparency::compute_attachment_slot_id_hash`.
 */
export function computeAttachmentSlotIdHash(
  organizationId: string,
  documentId: string,
  slotId: string,
): string {
  if (
    organizationId.length === 0 ||
    organizationId.includes(":") ||
    documentId.length === 0 ||
    documentId.includes(":") ||
    slotId.length === 0
  ) {
    throw new Error("Invalid attachment slot scope for transparency hashing");
  }
  const canonicalPayload = serializeKeyingCanonicalJson({
    documentId,
    organizationId,
    slotId,
    version: TRANSPARENCY_LEAF_VERSION,
  });
  return createHash("sha256")
    .update(`${ATTACHMENT_SLOT_FRAME_PREFIX}${canonicalPayload}}`, "utf8")
    .digest("hex");
}

async function enqueueActiveTransparencyLeaves(
  tx: DatabaseTransaction,
  leaves: readonly CanonicalTransparencyLeaf[],
): Promise<void> {
  const logId = resolveActiveTransparencyLogId();
  if (logId === null || leaves.length === 0) {
    return;
  }
  await enqueuePendingTransparencyLeaves(tx, { leaves, logId });
}

export async function enqueueRootIdentityPopTransparencyLeaf(
  tx: DatabaseTransaction,
  verifiedPop: VerifiedRootIdentityPop,
): Promise<void> {
  await enqueueActiveTransparencyLeaves(tx, [
    {
      identityBundleFingerprint: verifiedPop.identityBundleFingerprint,
      leafKind: "root_identity_pop",
      rootRecoveryKeyFingerprint: verifiedPop.rootRecoveryKeyFingerprint,
      rootSigningKeyFingerprint: verifiedPop.rootSigningKeyFingerprint,
      statementHash: verifiedPop.statementHash,
      userId: verifiedPop.userId,
    },
  ]);
}

export async function enqueueUserDeviceStateTransparencyLeaf(
  tx: DatabaseTransaction,
  input: {
    readonly deviceStateVersion: number;
    readonly keyEpoch: number;
    readonly prevStateHash: string | null;
    readonly stateHash: string;
    readonly userEncryptionKeyFingerprint: string;
    readonly userId: string;
  },
): Promise<void> {
  await enqueueActiveTransparencyLeaves(tx, [
    {
      deviceStateVersion: input.deviceStateVersion,
      keyEpoch: input.keyEpoch,
      leafKind: "user_device_state_head",
      prevHash: input.prevStateHash,
      stateHash: input.stateHash,
      userEncryptionKeyFingerprint: input.userEncryptionKeyFingerprint,
      userId: input.userId,
    },
  ]);
}

export async function enqueuePrincipalPolicyTransparencyLeaf(
  tx: DatabaseTransaction,
  input: {
    readonly organizationId: string;
    readonly state: StoredPrincipalState;
  },
): Promise<void> {
  const { organizationId, state } = input;
  await enqueueActiveTransparencyLeaves(tx, [
    {
      keyEpoch: state.keyEpoch,
      keyFingerprint: state.keyFingerprint,
      leafKind: "principal_policy_head",
      organizationId,
      policyVersion: state.version,
      prevHash: state.prevStateHash,
      principalId: state.principalId,
      principalType: state.principalType,
      stateHash: state.stateHash,
    },
  ]);
}

async function enqueueAccessManifestTransparencyLeaf(
  tx: DatabaseTransaction,
  objectKind: "container" | "document",
  objectId: string,
  manifest: {
    readonly manifestHash: string;
    readonly state: {
      readonly epoch: number;
      readonly organizationId: string;
      readonly previousManifestHash: string | null;
    };
  },
): Promise<void> {
  await enqueueActiveTransparencyLeaves(tx, [
    {
      epoch: manifest.state.epoch,
      leafKind: "access_manifest_head",
      manifestHash: manifest.manifestHash,
      objectId,
      objectKind,
      organizationId: manifest.state.organizationId,
      prevHash: manifest.state.previousManifestHash,
    },
  ]);
}

export async function enqueueContainerManifestTransparencyLeaf(
  tx: DatabaseTransaction,
  manifest: VerifiedContainerAccessManifest,
): Promise<void> {
  await enqueueAccessManifestTransparencyLeaf(
    tx,
    "container",
    manifest.state.containerId,
    manifest,
  );
}

export async function enqueueDocumentManifestTransparencyLeaf(
  tx: DatabaseTransaction,
  manifest: VerifiedDocumentLinkSetManifest,
): Promise<void> {
  await enqueueAccessManifestTransparencyLeaf(
    tx,
    "document",
    manifest.state.documentId,
    manifest,
  );
}

export async function enqueueDocumentContentKeyBundleTransparencyLeaf(
  tx: DatabaseTransaction,
  bundle: StoredDocumentContentKeyBundleWithTargets,
): Promise<void> {
  const logId = resolveActiveTransparencyLogId();
  if (logId === null || !bundle.epochCreated) {
    return;
  }
  let prevHash: string | null = null;
  if (bundle.contentKeyEpoch > 1) {
    const [priorEpoch] = await tx
      .select({ bundleHash: documentContentKeyEpochs.bundleHash })
      .from(documentContentKeyEpochs)
      .where(
        and(
          eq(documentContentKeyEpochs.documentId, bundle.documentId),
          eq(
            documentContentKeyEpochs.contentKeyEpoch,
            bundle.contentKeyEpoch - 1,
          ),
        ),
      )
      .limit(1);
    if (!priorEpoch) {
      throw new Error(
        `Missing previous content-key epoch ${bundle.contentKeyEpoch - 1} for document '${bundle.documentId}'`,
      );
    }
    prevHash = priorEpoch.bundleHash;
  }
  await enqueuePendingTransparencyLeaves(tx, {
    leaves: [
      {
        bundleHash: bundle.bundleHash,
        contentKeyCommitment: bundle.contentKeyCommitment,
        contentKeyEpoch: bundle.contentKeyEpoch,
        documentId: bundle.documentId,
        leafKind: "document_content_key_bundle",
        linkSetManifestHash: bundle.linkSetManifestHash,
        organizationId: bundle.currentTargets.organizationId,
        prevHash,
      },
    ],
    logId,
  });
}

async function resolvePriorAttachmentSlotEventHash(
  tx: DatabaseTransaction,
  logId: string,
  objectKey: string,
): Promise<string | null> {
  const [latestPending] = await tx
    .select({
      canonicalLeafJson: transparencyLogPendingLeaves.canonicalLeafJson,
    })
    .from(transparencyLogPendingLeaves)
    .where(
      and(
        eq(transparencyLogPendingLeaves.logId, logId),
        eq(transparencyLogPendingLeaves.objectKey, objectKey),
        eq(transparencyLogPendingLeaves.status, "pending"),
      ),
    )
    .orderBy(desc(transparencyLogPendingLeaves.pendingSeq))
    .limit(1);

  if (latestPending) {
    const parsed: unknown = JSON.parse(latestPending.canonicalLeafJson);
    if (
      typeof parsed === "object" &&
      parsed !== null &&
      "eventHash" in parsed &&
      typeof parsed.eventHash === "string"
    ) {
      return parsed.eventHash;
    }
  }

  const [tip] = await tx
    .select({ latestLineageHash: transparencyLogObjectTips.latestLineageHash })
    .from(transparencyLogObjectTips)
    .where(
      and(
        eq(transparencyLogObjectTips.logId, logId),
        eq(transparencyLogObjectTips.objectKey, objectKey),
      ),
    )
    .limit(1);
  return tip?.latestLineageHash ?? null;
}

async function enqueueAttachmentBindingEventTransparencyLeaf(
  tx: DatabaseTransaction,
  input: {
    readonly activeBindingEventHash: string | null;
    readonly bindingId: string;
    readonly blobId: string;
    readonly documentId: string;
    readonly documentManifestHash: string;
    readonly eventHash: string;
    readonly eventType: "attachment.bind" | "attachment.detach";
    readonly organizationId: string;
    readonly previousBindingId: string | null;
    readonly slotId: string;
  },
): Promise<CanonicalTransparencyLeaf | null> {
  const logId = resolveActiveTransparencyLogId();
  if (logId === null) {
    return null;
  }
  const slotIdHash = computeAttachmentSlotIdHash(
    input.organizationId,
    input.documentId,
    input.slotId,
  );
  const objectKey = `attachment-slot:${input.organizationId}:${input.documentId}:${slotIdHash}`;
  const prevHash =
    input.activeBindingEventHash ??
    (await resolvePriorAttachmentSlotEventHash(tx, logId, objectKey));
  const leaf: CanonicalTransparencyLeaf = {
    bindingId: input.bindingId,
    blobId: input.blobId,
    documentId: input.documentId,
    documentManifestHash: input.documentManifestHash,
    eventHash: input.eventHash,
    eventType: input.eventType,
    leafKind: "attachment_binding_event",
    organizationId: input.organizationId,
    prevHash,
    previousBindingId: input.previousBindingId,
    slotIdHash,
  };
  await enqueuePendingTransparencyLeaves(tx, {
    leaves: [leaf],
    logId,
  });
  return leaf;
}

export async function enqueueAttachmentBindTransparencyLeaf(
  tx: DatabaseTransaction,
  input: {
    readonly activeBinding: {
      readonly attachmentEventHash: string | null;
      readonly id: string;
    } | null;
    readonly organizationId: string;
    readonly verifiedBinding: VerifiedAttachmentBinding;
  },
): Promise<CanonicalTransparencyLeaf | null> {
  return enqueueAttachmentBindingEventTransparencyLeaf(tx, {
    activeBindingEventHash: input.activeBinding?.attachmentEventHash ?? null,
    bindingId: input.verifiedBinding.bindingId,
    blobId: input.verifiedBinding.blobId,
    documentId: input.verifiedBinding.documentId,
    documentManifestHash: input.verifiedBinding.documentManifestHash,
    eventHash: input.verifiedBinding.event.eventHash,
    eventType: "attachment.bind",
    organizationId: input.organizationId,
    previousBindingId: input.activeBinding?.id ?? null,
    slotId: input.verifiedBinding.slotId,
  });
}

export async function enqueueAttachmentDetachTransparencyLeaf(
  tx: DatabaseTransaction,
  input: {
    readonly activeBindingEventHash: string | null;
    readonly organizationId: string;
    readonly verifiedDetach: VerifiedAttachmentDetach;
  },
): Promise<CanonicalTransparencyLeaf | null> {
  return enqueueAttachmentBindingEventTransparencyLeaf(tx, {
    activeBindingEventHash: input.activeBindingEventHash,
    bindingId: input.verifiedDetach.bindingId,
    blobId: input.verifiedDetach.blobId,
    documentId: input.verifiedDetach.documentId,
    documentManifestHash: input.verifiedDetach.documentManifestHash,
    eventHash: input.verifiedDetach.event.eventHash,
    eventType: "attachment.detach",
    organizationId: input.organizationId,
    previousBindingId: null,
    slotId: input.verifiedDetach.slotId,
  });
}

function buildPurgeProofLeaf(input: {
  readonly eventHash: string;
  readonly objectId: string;
  readonly objectKind: "container" | "document";
  readonly organizationId: string;
  readonly prevHash: string;
  readonly sourceContainerId: string | null;
}): CanonicalTransparencyLeaf {
  return { ...input, leafKind: "purge_proof" };
}

export async function enqueueContainerDeletePurgeProofLeaves(
  tx: DatabaseTransaction,
  input: {
    readonly containerId: string;
    readonly containerManifestHash: string;
    readonly eventHash: string;
    readonly metadataDocumentId: string;
    readonly organizationId: string;
  },
): Promise<readonly CanonicalTransparencyLeaf[]> {
  const logId = resolveActiveTransparencyLogId();
  if (logId === null) {
    return [];
  }
  const leaves: CanonicalTransparencyLeaf[] = [
    buildPurgeProofLeaf({
      eventHash: input.eventHash,
      objectId: input.containerId,
      objectKind: "container",
      organizationId: input.organizationId,
      prevHash: input.containerManifestHash,
      sourceContainerId: null,
    }),
  ];
  const [metadataHead] = await tx
    .select({ manifestHash: accessManifestHeads.manifestHash })
    .from(accessManifestHeads)
    .where(
      and(
        eq(accessManifestHeads.objectKind, "document"),
        eq(accessManifestHeads.objectId, input.metadataDocumentId),
      ),
    )
    .limit(1);
  if (metadataHead) {
    leaves.push(
      buildPurgeProofLeaf({
        eventHash: input.eventHash,
        objectId: input.metadataDocumentId,
        objectKind: "document",
        organizationId: input.organizationId,
        prevHash: metadataHead.manifestHash,
        sourceContainerId: input.containerId,
      }),
    );
  }
  await enqueuePendingTransparencyLeaves(tx, { leaves, logId });
  return leaves;
}

export async function enqueueDocumentPurgeProofLeaf(
  tx: DatabaseTransaction,
  input: {
    readonly documentId: string;
    readonly documentManifestHash: string;
    readonly eventHash: string;
    readonly organizationId: string;
  },
): Promise<void> {
  await enqueueActiveTransparencyLeaves(tx, [
    buildPurgeProofLeaf({
      eventHash: input.eventHash,
      objectId: input.documentId,
      objectKind: "document",
      organizationId: input.organizationId,
      prevHash: input.documentManifestHash,
      sourceContainerId: null,
    }),
  ]);
}
