import { reportBackgroundFailure } from "../../diagnostics/reportBackgroundFailure";
import type { CanonicalTransparencyLeaf } from "../../workflows/transparency/leafTypes";
import { prepareCanonicalTransparencyLeaf } from "../../workflows/transparency/leafValidate";
import {
  MAX_ENVELOPE_REQUIRED_LEAVES,
  resolveCommittedTransparencyLeafHashes,
  resolveTransparencySigningKey,
} from "../../workflows/transparency/proofEnvelope";
import { TransparencyLogError } from "../../workflows/transparency/readLog";
import type { ApiServiceRuntime } from "../runtime";
import {
  buildExpectedAttachmentBindLeaf,
  expectedAttachmentKey,
  type ListedAttachmentForProof,
  loadMatchedAttachmentBindLeaves,
} from "./attachmentProofAttachment";
import { uniqueOrderedStrings } from "./objectLeafLoaders";
import {
  loadAccessManifestLeavesByHash,
  resolveRuntimeActiveTransparencyLogId,
  resolveServiceTransparencyProof,
  type TransparencyProofResolutionOptions,
  TransparencyProofServiceError,
} from "./proofAttachment";

async function resolveCommittedManifestLeavesByHash(
  runtime: ApiServiceRuntime,
  logId: string,
  manifestHashes: readonly string[],
): Promise<Map<string, CanonicalTransparencyLeaf>> {
  const leaves = await loadAccessManifestLeavesByHash(
    runtime.db,
    uniqueOrderedStrings(manifestHashes),
    { allowMissing: true },
  );
  const prepared: {
    readonly leaf: CanonicalTransparencyLeaf;
    readonly leafHash: string;
    readonly manifestHash: string;
  }[] = [];
  for (const leaf of leaves) {
    if (leaf.leafKind !== "access_manifest_head") continue;
    const prep = await prepareCanonicalTransparencyLeaf(leaf);
    prepared.push({
      leaf,
      leafHash: prep.leafHash,
      manifestHash: leaf.manifestHash,
    });
  }
  if (prepared.length === 0) return new Map();
  let committedHashes: ReadonlySet<string>;
  try {
    committedHashes = await resolveCommittedTransparencyLeafHashes({
      db: runtime.db,
      logId,
      reportFailure:
        runtime.reportTransparencyFailure ?? reportBackgroundFailure,
      requiredLeafHashes: prepared.map((entry) => entry.leafHash),
      signingKey: () =>
        resolveTransparencySigningKey(logId, runtime.transparencySigningKeys),
    });
  } catch (error) {
    if (error instanceof TransparencyLogError) {
      throw new TransparencyProofServiceError(
        error.message,
        error.status === 404 ? 503 : error.status,
        { cause: error },
      );
    }
    throw error;
  }
  return new Map(
    prepared
      .filter((entry) => committedHashes.has(entry.leafHash))
      .map((entry) => [entry.manifestHash, entry.leaf]),
  );
}

/**
 * Filters a recoverable-attachments page to rows whose `attachment_binding_event`
 * and `documentManifestHash` leaves are committed in the active log frontier,
 * dropping only unprovable/quarantined rows while preserving HTTP `503` for
 * unwitnessed logs or in-flight pending leaves so healthy detached files remain
 * recoverable.
 */
export async function filterProvableRecoverableAttachments<
  TAttachment extends ListedAttachmentForProof,
>(
  runtime: ApiServiceRuntime,
  input: {
    readonly attachments: readonly TAttachment[];
    readonly documentId: string;
  },
): Promise<{
  readonly attachments: TAttachment[];
  readonly bindingLeavesByKey: ReadonlyMap<string, CanonicalTransparencyLeaf>;
  readonly manifestLeavesByHash: ReadonlyMap<string, CanonicalTransparencyLeaf>;
}> {
  const activeLogId = resolveRuntimeActiveTransparencyLogId(runtime);
  if (activeLogId === null || input.attachments.length === 0) {
    return {
      attachments: [...input.attachments],
      bindingLeavesByKey: new Map(),
      manifestLeavesByHash: new Map(),
    };
  }
  const paired = input.attachments.map((attachment) => {
    const expected = buildExpectedAttachmentBindLeaf(
      input.documentId,
      attachment,
    );
    return {
      attachment,
      expected,
      key: expectedAttachmentKey(expected.objectKey, expected.eventHash),
    };
  });
  const uniqueExpected = [
    ...new Map(paired.map((entry) => [entry.key, entry.expected])).values(),
  ];
  const matchedBindings = await loadMatchedAttachmentBindLeaves(
    runtime,
    activeLogId,
    uniqueExpected,
    true,
  );
  const bindingSurviving = paired.filter((entry) =>
    matchedBindings.has(entry.key),
  );
  if (bindingSurviving.length === 0) {
    return {
      attachments: [],
      bindingLeavesByKey: new Map(),
      manifestLeavesByHash: new Map(),
    };
  }
  const committedManifests = await resolveCommittedManifestLeavesByHash(
    runtime,
    activeLogId,
    bindingSurviving.map((entry) => entry.attachment.documentManifestHash),
  );
  const provable = bindingSurviving.filter((entry) =>
    committedManifests.has(entry.attachment.documentManifestHash),
  );
  return {
    attachments: provable.map((entry) => entry.attachment),
    bindingLeavesByKey: matchedBindings,
    manifestLeavesByHash: committedManifests,
  };
}

export async function assembleFilteredAttachmentListProof(
  runtime: ApiServiceRuntime,
  input: {
    readonly attachments: readonly ListedAttachmentForProof[];
    readonly bindingLeavesByKey: ReadonlyMap<string, CanonicalTransparencyLeaf>;
    readonly documentId: string;
    readonly manifestLeavesByHash: ReadonlyMap<
      string,
      CanonicalTransparencyLeaf
    >;
  },
  options: TransparencyProofResolutionOptions = {},
) {
  if (
    resolveRuntimeActiveTransparencyLogId(runtime) === null ||
    input.attachments.length === 0
  ) {
    return undefined;
  }
  const budgeted = input.attachments.slice(0, MAX_ENVELOPE_REQUIRED_LEAVES);
  const bindingLeaves: CanonicalTransparencyLeaf[] = [];
  const seenBindingKeys = new Set<string>();
  for (const attachment of budgeted) {
    const expected = buildExpectedAttachmentBindLeaf(
      input.documentId,
      attachment,
    );
    const key = expectedAttachmentKey(expected.objectKey, expected.eventHash);
    if (seenBindingKeys.has(key)) continue;
    seenBindingKeys.add(key);
    const leaf = input.bindingLeavesByKey.get(key);
    if (leaf) bindingLeaves.push(leaf);
  }
  const manifestBudget = Math.max(
    0,
    MAX_ENVELOPE_REQUIRED_LEAVES - bindingLeaves.length,
  );
  const manifestLeaves = uniqueOrderedStrings(
    budgeted.map((attachment) => attachment.documentManifestHash),
  )
    .slice(0, manifestBudget)
    .flatMap((hash) => {
      const leaf = input.manifestLeavesByHash.get(hash);
      return leaf ? [leaf] : [];
    });
  return resolveServiceTransparencyProof(
    runtime,
    [...bindingLeaves, ...manifestLeaves],
    options,
  );
}
