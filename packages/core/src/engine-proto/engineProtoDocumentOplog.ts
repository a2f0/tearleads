import type {
  EngineDocumentOpAttribution,
  EngineInspectDeletedRegionsResult,
  EngineInspectDeletedRowsResult,
  EngineInspectFieldHistoryInput,
  EngineInspectFieldHistoryResult,
  EngineInspectRowHistoryInput,
  EngineInspectRowHistoryResult,
  EngineVerifyProvenanceBundleInput,
  EngineVerifyProvenanceBundleResult,
} from "../engine/engineDocumentOplogTypes";
import type {
  DocumentOpAttribution,
  InspectDeletedRegionsResponse,
  InspectDeletedRowsResponse,
  InspectFieldHistoryResponse,
  InspectRowHistoryResponse,
  VerifyProvenanceBundleResponse,
} from "../generated/tearleads/engine/v1/documents_blame_pb";
import { toOptionalBigInt } from "./engineProtoBackupMethods";

function mapOpAttribution(
  attr: DocumentOpAttribution | undefined,
): EngineDocumentOpAttribution | null {
  if (!attr) return null;
  return {
    authorityKind: attr.authorityKind,
    writerKeyFingerprint: attr.writerKeyFingerprint,
    writerUserId: attr.writerUserId,
  };
}

function mapCommonHistoryEntry(entry: {
  readonly committedAt: bigint;
  readonly lamport: number;
  readonly opCounter: number;
  readonly opPeerId: string;
  readonly writer?: DocumentOpAttribution | undefined;
}) {
  return {
    committedAt: Number(entry.committedAt),
    lamport: entry.lamport,
    opCounter: entry.opCounter,
    opPeerId: entry.opPeerId,
    writer: mapOpAttribution(entry.writer),
  };
}

export function buildCommonOplogRequest(params: {
  readonly localId: string;
  readonly appKind?: string;
  readonly stopIndex?: number;
}) {
  return {
    ...(params.appKind !== undefined ? { appKind: params.appKind } : {}),
    localId: params.localId,
    ...(params.stopIndex !== undefined
      ? { stopIndex: toOptionalBigInt(params.stopIndex, "stopIndex", false) }
      : {}),
  };
}

export function buildInspectFieldHistoryRequest(
  params: EngineInspectFieldHistoryInput,
) {
  return { ...buildCommonOplogRequest(params), fieldKey: params.fieldKey };
}

export function buildInspectRowHistoryRequest(
  params: EngineInspectRowHistoryInput,
) {
  return { ...buildCommonOplogRequest(params), rowId: params.rowId };
}

export function mapInspectFieldHistoryResponse(
  res: InspectFieldHistoryResponse,
): EngineInspectFieldHistoryResult {
  return {
    entries: res.entries.map((entry) => ({
      ...mapCommonHistoryEntry(entry),
      deleted: entry.deleted,
      value: entry.value ?? null,
    })),
    fieldKey: res.fieldKey,
    localId: res.localId,
  };
}

export function mapInspectRowHistoryResponse(
  res: InspectRowHistoryResponse,
): EngineInspectRowHistoryResult {
  return {
    entries: res.entries.map((entry) => ({
      ...mapCommonHistoryEntry(entry),
      action: entry.action,
      cellChanges: entry.cellChanges.map((c) => ({
        deleted: c.deleted,
        fieldKey: c.fieldKey,
        value: c.value ?? null,
      })),
    })),
    localId: res.localId,
    rowId: res.rowId,
  };
}

export function mapInspectDeletedRegionsResponse(
  res: InspectDeletedRegionsResponse,
): EngineInspectDeletedRegionsResult {
  return {
    localId: res.localId,
    regions: res.regions.map((region) => ({
      author: mapOpAttribution(region.author),
      authorEndCounter: region.authorEndCounter,
      authorPeerId: region.authorPeerId,
      authorStartCounter: region.authorStartCounter,
      deleter: mapOpAttribution(region.deleter),
      deleterCommittedAt: Number(region.deleterCommittedAt),
      deleterCounter: region.deleterCounter,
      deleterPeerId: region.deleterPeerId,
      text: region.text,
    })),
  };
}

export function mapInspectDeletedRowsResponse(
  res: InspectDeletedRowsResponse,
): EngineInspectDeletedRowsResult {
  return {
    localId: res.localId,
    rows: res.rows.map((row) => ({
      createdBy: mapOpAttribution(row.createdBy),
      deletedAt: Number(row.deletedAt),
      deletedBy: mapOpAttribution(row.deletedBy),
      deleteCounter: row.deleteCounter,
      deletePeerId: row.deletePeerId,
      fields: { ...row.fields },
      rowId: row.rowId,
    })),
  };
}

export function buildVerifyProvenanceBundleRequest(
  params: EngineVerifyProvenanceBundleInput,
) {
  return {
    allowExpiredFreshness: params.allowExpiredFreshness === true,
    bundleJson: params.bundleJson,
    ...(params.nowUnixSeconds !== undefined
      ? {
          nowUnixSeconds: toOptionalBigInt(
            params.nowUnixSeconds,
            "nowUnixSeconds",
            true,
          ),
        }
      : {}),
    ...(params.trustManifestJson !== undefined
      ? { trustManifestJson: params.trustManifestJson }
      : {}),
  };
}

export function mapVerifyProvenanceBundleResponse(
  res: VerifyProvenanceBundleResponse,
): EngineVerifyProvenanceBundleResult {
  return { reportJson: res.reportJson };
}
