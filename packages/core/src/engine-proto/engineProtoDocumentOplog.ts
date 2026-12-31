import type {
  EngineDeletedRowTombstone,
  EngineDeletedTextRegion,
  EngineDocumentOpAttribution,
  EngineFieldHistoryEntry,
  EngineInspectDeletedRegionsInput,
  EngineInspectDeletedRegionsResult,
  EngineInspectDeletedRowsInput,
  EngineInspectDeletedRowsResult,
  EngineInspectFieldHistoryInput,
  EngineInspectFieldHistoryResult,
  EngineInspectRowHistoryInput,
  EngineInspectRowHistoryResult,
  EngineRowHistoryEntry,
  EngineVerifyProvenanceBundleInput,
  EngineVerifyProvenanceBundleResult,
} from "../engine/engineDocumentOplogTypes";
import type {
  DeletedRowTombstoneProto,
  DeletedTextRegionProto,
  DocumentOpAttribution,
  FieldHistoryEntryProto,
  InspectDeletedRegionsResponse,
  InspectDeletedRowsResponse,
  InspectFieldHistoryResponse,
  InspectRowHistoryResponse,
  RowHistoryEntryProto,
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

function commonOplogFields(params: {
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
  return {
    ...commonOplogFields(params),
    fieldKey: params.fieldKey,
  };
}

function mapFieldHistoryEntry(
  entry: FieldHistoryEntryProto,
): EngineFieldHistoryEntry {
  return {
    committedAt: Number(entry.committedAt),
    deleted: entry.deleted,
    lamport: entry.lamport,
    opCounter: entry.opCounter,
    opPeerId: entry.opPeerId,
    value: entry.value ?? null,
    writer: mapOpAttribution(entry.writer),
  };
}

export function mapInspectFieldHistoryResponse(
  res: InspectFieldHistoryResponse,
): EngineInspectFieldHistoryResult {
  return {
    entries: res.entries.map(mapFieldHistoryEntry),
    fieldKey: res.fieldKey,
    localId: res.localId,
  };
}

export function buildInspectRowHistoryRequest(
  params: EngineInspectRowHistoryInput,
) {
  return {
    ...commonOplogFields(params),
    rowId: params.rowId,
  };
}

function mapRowHistoryEntry(
  entry: RowHistoryEntryProto,
): EngineRowHistoryEntry {
  return {
    action: entry.action,
    cellChanges: entry.cellChanges.map((c) => ({
      deleted: c.deleted,
      fieldKey: c.fieldKey,
      value: c.value ?? null,
    })),
    committedAt: Number(entry.committedAt),
    lamport: entry.lamport,
    opCounter: entry.opCounter,
    opPeerId: entry.opPeerId,
    writer: mapOpAttribution(entry.writer),
  };
}

export function mapInspectRowHistoryResponse(
  res: InspectRowHistoryResponse,
): EngineInspectRowHistoryResult {
  return {
    entries: res.entries.map(mapRowHistoryEntry),
    localId: res.localId,
    rowId: res.rowId,
  };
}

export function buildInspectDeletedRegionsRequest(
  params: EngineInspectDeletedRegionsInput,
) {
  return commonOplogFields(params);
}

function mapDeletedTextRegion(
  region: DeletedTextRegionProto,
): EngineDeletedTextRegion {
  return {
    author: mapOpAttribution(region.author),
    authorEndCounter: region.authorEndCounter,
    authorPeerId: region.authorPeerId,
    authorStartCounter: region.authorStartCounter,
    deleter: mapOpAttribution(region.deleter),
    deleterCommittedAt: Number(region.deleterCommittedAt),
    deleterCounter: region.deleterCounter,
    deleterPeerId: region.deleterPeerId,
    text: region.text,
  };
}

export function mapInspectDeletedRegionsResponse(
  res: InspectDeletedRegionsResponse,
): EngineInspectDeletedRegionsResult {
  return {
    localId: res.localId,
    regions: res.regions.map(mapDeletedTextRegion),
  };
}

export function buildInspectDeletedRowsRequest(
  params: EngineInspectDeletedRowsInput,
) {
  return commonOplogFields(params);
}

function mapDeletedRowTombstone(
  row: DeletedRowTombstoneProto,
): EngineDeletedRowTombstone {
  return {
    createdBy: mapOpAttribution(row.createdBy),
    deletedAt: Number(row.deletedAt),
    deletedBy: mapOpAttribution(row.deletedBy),
    deleteCounter: row.deleteCounter,
    deletePeerId: row.deletePeerId,
    fields: { ...row.fields },
    rowId: row.rowId,
  };
}

export function mapInspectDeletedRowsResponse(
  res: InspectDeletedRowsResponse,
): EngineInspectDeletedRowsResult {
  return {
    localId: res.localId,
    rows: res.rows.map(mapDeletedRowTombstone),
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
