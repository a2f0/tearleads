import {
  transparencyLogEntries,
  transparencyLogPendingLeaves,
  transparencyLogs,
} from "@tearleads/api-shared/schema";
import type {
  BlobAttachmentSummary,
  TransparencyProofEnvelope,
} from "@tearleads/validators/response";
import { and, eq, inArray } from "drizzle-orm";
import { reportBackgroundFailure } from "../../diagnostics/reportBackgroundFailure";
import { computeAttachmentSlotIdHash } from "../../workflows/transparency/activeLog";
import type { CanonicalTransparencyLeaf } from "../../workflows/transparency/leafTypes";
import {
  drainTransparencyLogForEnvelope,
  MAX_ENVELOPE_REQUIRED_LEAVES,
  resolveTransparencySigningKey,
  type TransparencyDrainGuard,
} from "../../workflows/transparency/proofEnvelope";
import { TransparencyLogError } from "../../workflows/transparency/readLog";
import type { ApiServiceRuntime } from "../runtime";
import {
  type DocumentContentKeyEpochRef,
  loadDocumentContentKeyBundleLeaves,
  uniqueOrderedStrings,
} from "./objectLeafLoaders";
import {
  loadAccessManifestLeavesByHash,
  resolveRuntimeActiveTransparencyLogId,
  resolveServiceTransparencyProof,
  type TransparencyProofResolutionOptions,
  TransparencyProofServiceError,
  wrapPostCommitProofError,
} from "./proofAttachment";

interface ExpectedAttachmentBindLeaf {
  readonly bindingId: string;
  readonly blobId: string;
  readonly documentId: string;
  readonly documentManifestHash: string;
  readonly eventHash: string;
  readonly objectKey: string;
  readonly organizationId: string;
  readonly previousBindingId: string | null;
  readonly slotIdHash: string;
}

export type ListedAttachmentForProof = Pick<
  BlobAttachmentSummary,
  | "bindingEvent"
  | "bindingId"
  | "blobId"
  | "blobKekTargets"
  | "documentManifestHash"
  | "previousBindingId"
  | "slotId"
>;

export function expectedAttachmentKey(
  objectKey: string,
  eventHash: string,
): string {
  return `${objectKey}:${eventHash}`;
}

function parseMatchingAttachmentBindLeaf(
  canonicalLeafJson: string,
  expected: ExpectedAttachmentBindLeaf,
): CanonicalTransparencyLeaf | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(canonicalLeafJson);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null) {
    return null;
  }
  const field = (name: string): unknown => Reflect.get(parsed, name);
  const prevHash = field("prevHash");
  if (
    field("leafKind") !== "attachment_binding_event" ||
    field("eventType") !== "attachment.bind" ||
    field("organizationId") !== expected.organizationId ||
    field("documentId") !== expected.documentId ||
    field("slotIdHash") !== expected.slotIdHash ||
    field("blobId") !== expected.blobId ||
    field("bindingId") !== expected.bindingId ||
    field("previousBindingId") !== expected.previousBindingId ||
    field("eventHash") !== expected.eventHash ||
    field("documentManifestHash") !== expected.documentManifestHash ||
    (prevHash !== null && typeof prevHash !== "string")
  ) {
    return null;
  }
  return {
    bindingId: expected.bindingId,
    blobId: expected.blobId,
    documentId: expected.documentId,
    documentManifestHash: expected.documentManifestHash,
    eventHash: expected.eventHash,
    eventType: "attachment.bind",
    leafKind: "attachment_binding_event",
    organizationId: expected.organizationId,
    prevHash,
    previousBindingId: expected.previousBindingId,
    slotIdHash: expected.slotIdHash,
  };
}

async function queryMatchedAttachmentBindLeaves(
  runtime: ApiServiceRuntime,
  logId: string,
  expectedList: readonly ExpectedAttachmentBindLeaf[],
): Promise<Map<string, CanonicalTransparencyLeaf>> {
  const objectKeys = uniqueOrderedStrings(
    expectedList.map((item) => item.objectKey),
  );
  const eventHashes = uniqueOrderedStrings(
    expectedList.map((item) => item.eventHash),
  );
  const rows = await runtime.db
    .select({
      canonicalLeafJson: transparencyLogEntries.canonicalLeafJson,
      lineageHash: transparencyLogEntries.lineageHash,
      objectKey: transparencyLogEntries.objectKey,
    })
    .from(transparencyLogEntries)
    .where(
      and(
        eq(transparencyLogEntries.logId, logId),
        inArray(transparencyLogEntries.objectKey, objectKeys),
        inArray(transparencyLogEntries.lineageHash, eventHashes),
      ),
    );
  const expectedByKey = new Map(
    expectedList.map((item) => [
      expectedAttachmentKey(item.objectKey, item.eventHash),
      item,
    ]),
  );
  const matched = new Map<string, CanonicalTransparencyLeaf>();
  for (const row of rows) {
    const key = expectedAttachmentKey(row.objectKey, row.lineageHash);
    const expected = expectedByKey.get(key);
    if (!expected) continue;
    const leaf = parseMatchingAttachmentBindLeaf(
      row.canonicalLeafJson,
      expected,
    );
    if (leaf) {
      matched.set(key, leaf);
    }
  }
  return matched;
}

async function drainActiveLogForAttachmentRead(
  runtime: ApiServiceRuntime,
  logId: string,
  drainGuard?: TransparencyDrainGuard | undefined,
): Promise<boolean> {
  try {
    return await drainTransparencyLogForEnvelope(
      {
        db: runtime.db,
        drainGuard,
        reportFailure:
          runtime.reportTransparencyFailure ?? reportBackgroundFailure,
        signingKey: () =>
          resolveTransparencySigningKey(logId, runtime.transparencySigningKeys),
      },
      logId,
    );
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
}

async function hasMatchingInFlightAttachmentLeaf(
  runtime: ApiServiceRuntime,
  logId: string,
  missing: readonly ExpectedAttachmentBindLeaf[],
): Promise<boolean> {
  const rows = await runtime.db
    .select({
      canonicalLeafJson: transparencyLogPendingLeaves.canonicalLeafJson,
      objectKey: transparencyLogPendingLeaves.objectKey,
    })
    .from(transparencyLogPendingLeaves)
    .where(
      and(
        eq(transparencyLogPendingLeaves.logId, logId),
        inArray(transparencyLogPendingLeaves.status, ["pending", "sequenced"]),
        inArray(
          transparencyLogPendingLeaves.objectKey,
          uniqueOrderedStrings(missing.map((item) => item.objectKey)),
        ),
      ),
    );
  for (const row of rows) {
    for (const expected of missing) {
      if (
        row.objectKey === expected.objectKey &&
        parseMatchingAttachmentBindLeaf(row.canonicalLeafJson, expected) !==
          null
      ) {
        return true;
      }
    }
  }
  return false;
}

export async function loadMatchedAttachmentBindLeaves(
  runtime: ApiServiceRuntime,
  logId: string,
  expectedList: readonly ExpectedAttachmentBindLeaf[],
  isolateMissing: boolean,
  drainGuard?: TransparencyDrainGuard | undefined,
): Promise<Map<string, CanonicalTransparencyLeaf>> {
  const [log] = await runtime.db
    .select({
      status: transparencyLogs.status,
      witnessedCheckpoint: transparencyLogs.witnessedCheckpoint,
    })
    .from(transparencyLogs)
    .where(eq(transparencyLogs.logId, logId))
    .limit(1);
  if (!log || log.status === "draft" || log.status === "aborted") {
    throw new TransparencyProofServiceError("Transparency log not found", 503);
  }
  if (log.witnessedCheckpoint === null) {
    throw new TransparencyProofServiceError(
      "Transparency log has no witnessed checkpoint yet",
      503,
    );
  }

  let matched = await queryMatchedAttachmentBindLeaves(
    runtime,
    logId,
    expectedList,
  );
  if (
    matched.size < expectedList.length &&
    log.status === "active" &&
    (await drainActiveLogForAttachmentRead(runtime, logId, drainGuard))
  ) {
    matched = await queryMatchedAttachmentBindLeaves(
      runtime,
      logId,
      expectedList,
    );
  }

  const missing = expectedList.filter(
    (item) =>
      !matched.has(expectedAttachmentKey(item.objectKey, item.eventHash)),
  );
  if (missing.length > 0) {
    if (await hasMatchingInFlightAttachmentLeaf(runtime, logId, missing)) {
      throw new TransparencyProofServiceError(
        "Required transparency leaf is still pending in the log queue",
        503,
      );
    }
    if (!isolateMissing) {
      throw new TransparencyProofServiceError(
        "Required attachment binding leaf is unavailable for transparency proof",
        409,
      );
    }
  }

  return matched;
}

export function buildExpectedAttachmentBindLeaf(
  documentId: string,
  attachment: ListedAttachmentForProof,
): ExpectedAttachmentBindLeaf {
  const organizationId = attachment.blobKekTargets.organizationId;
  const slotIdHash = computeAttachmentSlotIdHash(
    organizationId,
    documentId,
    attachment.slotId,
  );
  return {
    bindingId: attachment.bindingId,
    blobId: attachment.blobId,
    documentId,
    documentManifestHash: attachment.documentManifestHash,
    eventHash: attachment.bindingEvent.eventHash,
    objectKey: `attachment-slot:${organizationId}:${documentId}:${slotIdHash}`,
    organizationId,
    previousBindingId: attachment.previousBindingId,
    slotIdHash,
  };
}

/**
 * Resolves the post-commit transparency proof for
 * `POST /blobs/{blobId}/attachment-bindings` and
 * `POST /blobs/{blobId}/attachment-bindings/{bindingId}/detach` after all
 * realtime publishes have run. Normalizes any proof failure to HTTP `503`.
 */
export async function resolveAttachmentMutationTransparencyProof(
  runtime: ApiServiceRuntime,
  input: {
    readonly attachmentLeaf: CanonicalTransparencyLeaf | null;
    readonly containerRekeyManifestHashes?: readonly string[] | undefined;
    readonly createdDocumentDekRef?: DocumentContentKeyEpochRef | undefined;
    readonly extraLeaves?: readonly CanonicalTransparencyLeaf[] | undefined;
  },
  options: TransparencyProofResolutionOptions = {},
): Promise<TransparencyProofEnvelope | undefined> {
  if (resolveRuntimeActiveTransparencyLogId(runtime) === null) {
    return undefined;
  }
  try {
    if (input.attachmentLeaf === null) {
      throw new TransparencyProofServiceError(
        "Committed attachment transparency leaf was not captured",
        503,
      );
    }
    const dekRefs = input.createdDocumentDekRef
      ? [input.createdDocumentDekRef]
      : [];
    const extraLeaves = input.extraLeaves ?? [];
    const manifestBudget = Math.max(
      0,
      MAX_ENVELOPE_REQUIRED_LEAVES - 1 - dekRefs.length - extraLeaves.length,
    );
    const manifestHashes = uniqueOrderedStrings(
      input.containerRekeyManifestHashes ?? [],
    ).slice(0, manifestBudget);
    const [dekLeaves, manifestLeaves] = await Promise.all([
      loadDocumentContentKeyBundleLeaves(runtime.db, dekRefs),
      loadAccessManifestLeavesByHash(runtime.db, manifestHashes),
    ]);
    return await resolveServiceTransparencyProof(
      runtime,
      [input.attachmentLeaf, ...dekLeaves, ...extraLeaves, ...manifestLeaves],
      { ...options, postCommit: true },
    );
  } catch (error) {
    throw wrapPostCommitProofError(error);
  }
}

async function enrichOverflowAttachmentsWithPrevEventHash<
  T extends ListedAttachmentForProof,
>(
  runtime: ApiServiceRuntime,
  activeLogId: string,
  documentId: string,
  overflowSlice: readonly T[],
  drainGuard: TransparencyDrainGuard,
): Promise<T[]> {
  const expectedByKey = new Map<string, ExpectedAttachmentBindLeaf>();
  for (const attachment of overflowSlice) {
    const expected = buildExpectedAttachmentBindLeaf(documentId, attachment);
    const key = expectedAttachmentKey(expected.objectKey, expected.eventHash);
    if (!expectedByKey.has(key)) expectedByKey.set(key, expected);
  }
  const matched = await loadMatchedAttachmentBindLeaves(
    runtime,
    activeLogId,
    [...expectedByKey.values()],
    false,
    drainGuard,
  );
  return overflowSlice.map((attachment) => {
    const expected = buildExpectedAttachmentBindLeaf(documentId, attachment);
    const leaf = matched.get(
      expectedAttachmentKey(expected.objectKey, expected.eventHash),
    );
    return leaf?.leafKind === "attachment_binding_event"
      ? { ...attachment, previousEventHash: leaf.prevHash }
      : attachment;
  });
}

/**
 * Resolves a priority-budgeted Gate 3 transparency proof for
 * `GET /documents/{documentId}/attachments`: prioritizes
 * `attachment_binding_event` leaves (resolved & field-verified from
 * `transparency_log_entries` after draining any pending leaves) before
 * `documentManifestHash` `access_manifest_head` leaves up to
 * `MAX_ENVELOPE_REQUIRED_LEAVES` (1,024).
 */
export async function resolveAttachmentListWithTransparencyProof<
  T extends ListedAttachmentForProof,
>(
  runtime: ApiServiceRuntime,
  input: {
    readonly attachments: readonly T[];
    readonly documentId: string;
  },
  options: TransparencyProofResolutionOptions = {},
): Promise<{
  readonly attachments: readonly T[];
  readonly transparencyProof?: TransparencyProofEnvelope | undefined;
}> {
  const activeLogId = resolveRuntimeActiveTransparencyLogId(runtime);
  if (activeLogId === null || input.attachments.length === 0) {
    return { attachments: input.attachments };
  }
  const drainGuard: TransparencyDrainGuard = { drained: false };
  const budgetedAttachments = input.attachments.slice(
    0,
    MAX_ENVELOPE_REQUIRED_LEAVES,
  );
  const expectedByKey = new Map<string, ExpectedAttachmentBindLeaf>();
  for (const attachment of budgetedAttachments) {
    const expected = buildExpectedAttachmentBindLeaf(
      input.documentId,
      attachment,
    );
    const key = expectedAttachmentKey(expected.objectKey, expected.eventHash);
    if (!expectedByKey.has(key)) expectedByKey.set(key, expected);
  }
  const expectedBindings = [...expectedByKey.values()];
  const manifestBudget = Math.max(
    0,
    MAX_ENVELOPE_REQUIRED_LEAVES - expectedBindings.length,
  );
  const manifestHashes = uniqueOrderedStrings(
    budgetedAttachments.map((attachment) => attachment.documentManifestHash),
  ).slice(0, manifestBudget);

  const matched = await loadMatchedAttachmentBindLeaves(
    runtime,
    activeLogId,
    expectedBindings,
    false,
    drainGuard,
  );
  const bindingLeaves = expectedBindings.flatMap((item) => {
    const leaf = matched.get(
      expectedAttachmentKey(item.objectKey, item.eventHash),
    );
    return leaf ? [leaf] : [];
  });
  const manifestLeaves = await loadAccessManifestLeavesByHash(
    runtime.db,
    manifestHashes,
  );
  const attachments =
    input.attachments.length <= MAX_ENVELOPE_REQUIRED_LEAVES
      ? input.attachments
      : [
          ...budgetedAttachments,
          ...(await enrichOverflowAttachmentsWithPrevEventHash(
            runtime,
            activeLogId,
            input.documentId,
            input.attachments.slice(MAX_ENVELOPE_REQUIRED_LEAVES),
            drainGuard,
          )),
        ];
  const transparencyProof = await resolveServiceTransparencyProof(
    runtime,
    [...bindingLeaves, ...manifestLeaves],
    options,
  );
  return { attachments, transparencyProof };
}
