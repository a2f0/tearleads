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
import { isTransientDatabaseFailure } from "../../utils/databaseErrors";
import { computeAttachmentSlotIdHash } from "../../workflows/transparency/activeLog";
import { sequenceAndSignTransparencyLog } from "../../workflows/transparency/checkpointSigner";
import type { CanonicalTransparencyLeaf } from "../../workflows/transparency/leafTypes";
import {
  MAX_ENVELOPE_REQUIRED_LEAVES,
  resolveTransparencySigningKey,
} from "../../workflows/transparency/proofEnvelope";
import { createQuarantinedLeafReporter } from "../../workflows/transparency/sequenceSweep";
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
): Promise<boolean> {
  const signingKey = resolveTransparencySigningKey(
    logId,
    runtime.transparencySigningKeys,
  );
  if (signingKey === undefined) {
    return false;
  }
  try {
    await sequenceAndSignTransparencyLog(runtime.db, {
      logId,
      onQuarantinedLeaf: createQuarantinedLeafReporter(
        undefined,
        runtime.reportTransparencyFailure ?? reportBackgroundFailure,
      ),
      signingKey,
    });
    return true;
  } catch (error) {
    if (isTransientDatabaseFailure(error)) {
      throw error;
    }
    throw new TransparencyProofServiceError(
      "Transparency log sequencing or checkpoint signing failed",
      503,
      { cause: error },
    );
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
    (await drainActiveLogForAttachmentRead(runtime, logId))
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
    const manifestBudget = Math.max(
      0,
      MAX_ENVELOPE_REQUIRED_LEAVES - 1 - dekRefs.length,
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
      [input.attachmentLeaf, ...dekLeaves, ...manifestLeaves],
      { ...options, postCommit: true },
    );
  } catch (error) {
    throw wrapPostCommitProofError(error);
  }
}

/**
 * Resolves a priority-budgeted Gate 3 transparency proof for
 * `GET /documents/{documentId}/attachments`: prioritizes
 * `attachment_binding_event` leaves (resolved & field-verified from
 * `transparency_log_entries` after draining any pending leaves) before
 * `documentManifestHash` `access_manifest_head` leaves up to
 * `MAX_ENVELOPE_REQUIRED_LEAVES` (1,024).
 */
export async function resolveAttachmentListTransparencyProof(
  runtime: ApiServiceRuntime,
  input: {
    readonly attachments: readonly ListedAttachmentForProof[];
    readonly documentId: string;
  },
  options: TransparencyProofResolutionOptions = {},
): Promise<TransparencyProofEnvelope | undefined> {
  const activeLogId = resolveRuntimeActiveTransparencyLogId(runtime);
  if (activeLogId === null || input.attachments.length === 0) {
    return undefined;
  }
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
  return resolveServiceTransparencyProof(
    runtime,
    [...bindingLeaves, ...manifestLeaves],
    options,
  );
}
