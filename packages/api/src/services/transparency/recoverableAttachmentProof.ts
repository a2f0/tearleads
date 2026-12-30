import { reportBackgroundFailure } from "../../diagnostics/reportBackgroundFailure";
import type { CanonicalTransparencyLeaf } from "../../workflows/transparency/leafTypes";
import { prepareCanonicalTransparencyLeaf } from "../../workflows/transparency/leafValidate";
import {
  MAX_ENVELOPE_REQUIRED_LEAVES,
  type TransparencyDrainGuard,
} from "../../workflows/transparency/proofEnvelope";
import type { ApiServiceRuntime } from "../runtime";
import {
  buildExpectedAttachmentBindLeaf,
  expectedAttachmentKey,
  type ListedAttachmentForProof,
  loadMatchedAttachmentBindLeaves,
} from "./attachmentProofAttachment";
import {
  resolveCommittedLeafHashesOrThrow,
  uniqueOrderedStrings,
} from "./objectLeafLoaders";
import {
  loadAccessManifestLeavesByHash,
  resolveRuntimeActiveTransparencyLogId,
  resolveServiceTransparencyProof,
  type TransparencyProofResolutionOptions,
} from "./proofAttachment";

async function resolveCommittedManifestLeavesByHash(
  runtime: ApiServiceRuntime,
  logId: string,
  manifestHashes: readonly string[],
  drainGuard?: TransparencyDrainGuard | undefined,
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
  const committedHashes = await resolveCommittedLeafHashesOrThrow(
    runtime,
    logId,
    prepared.map((entry) => entry.leafHash),
    drainGuard,
  );
  return new Map(
    prepared
      .filter((entry) => committedHashes.has(entry.leafHash))
      .map((entry) => [entry.manifestHash, entry.leaf]),
  );
}

/**
 * Filters a recoverable-attachments page to rows whose `attachment_binding_event`
 * and `documentManifestHash` leaves are committed in the active log frontier,
 * reporting omitted rows via `runtime.reportTransparencyFailure` while
 * preserving HTTP `503` for unwitnessed logs or in-flight pending leaves so
 * healthy detached files remain recoverable.
 */
export async function filterProvableRecoverableAttachments<
  TAttachment extends ListedAttachmentForProof,
>(
  runtime: ApiServiceRuntime,
  input: {
    readonly attachments: readonly TAttachment[];
    readonly documentId: string;
    readonly drainGuard?: TransparencyDrainGuard | undefined;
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
    input.drainGuard,
  );
  const bindingSurviving = paired.filter((entry) =>
    matchedBindings.has(entry.key),
  );
  const committedManifests =
    bindingSurviving.length === 0
      ? new Map<string, CanonicalTransparencyLeaf>()
      : await resolveCommittedManifestLeavesByHash(
          runtime,
          activeLogId,
          bindingSurviving.map(
            (entry) => entry.attachment.documentManifestHash,
          ),
          input.drainGuard,
        );
  const provable = bindingSurviving.filter((entry) =>
    committedManifests.has(entry.attachment.documentManifestHash),
  );
  const omittedCount = paired.length - provable.length;
  if (omittedCount > 0) {
    const reportFailure =
      runtime.reportTransparencyFailure ?? reportBackgroundFailure;
    reportFailure(
      new Error(
        `Omitted ${omittedCount} unprovable recoverable attachment row(s) on '${activeLogId}' for document ${input.documentId}`,
      ),
      "transparency.sequence",
    );
  }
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
