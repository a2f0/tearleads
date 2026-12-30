export interface VerifiedProvenanceLogSummary {
  readonly logId: string;
  readonly witnessedTreeSize: number;
  readonly witnessedLogRoot: string;
  readonly quorumTimestampUnixSeconds: number;
  readonly requiredWitnesses: number;
  readonly verifiedWitnessIds: ReadonlyArray<string>;
  readonly verifiedLeafCount: number;
}

export interface VerifiedProvenanceUpdateSummary {
  readonly updateId: string;
  readonly sequence: number;
  readonly signedAt: string;
  readonly writerUserId: string;
  readonly writerDeviceId: string;
  readonly writerDeviceLabel: string | null;
  readonly writerKeyFingerprint: string;
  readonly contentKeyEpoch: number;
  readonly transparencyLogId: string;
  readonly transparencyLeafIndex: number;
  readonly witnessedUpperBoundUnixSeconds: number;
  readonly causalDependencyUpdateIds: ReadonlyArray<string>;
}

export interface VerifiedProvenanceContributorSummary {
  readonly writerUserId: string;
  readonly writerKeyFingerprint: string;
  readonly authorUserIds: ReadonlyArray<string>;
  readonly spanCount: number;
  readonly opCount: number;
}

export interface VerifiedProvenanceBundleSummary {
  readonly documentId: string;
  readonly organizationId: string;
  readonly apiOrigin: string;
  readonly exportedAt: string;
  readonly usedEmbeddedTrustManifest: boolean;
  readonly verifiedLeafCount: number;
  readonly replayedPeerCount: number;
  readonly replayedOpCount: number;
  readonly logs: ReadonlyArray<VerifiedProvenanceLogSummary>;
  readonly updates: ReadonlyArray<VerifiedProvenanceUpdateSummary>;
  readonly contributors: ReadonlyArray<VerifiedProvenanceContributorSummary>;
}

export type DocumentProvenanceBundleState =
  | { readonly status: "idle" }
  | { readonly status: "exporting" }
  | {
      readonly status: "exported";
      readonly fileName: string;
      readonly report: VerifiedProvenanceBundleSummary;
    }
  | { readonly status: "verifying"; readonly fileName: string }
  | {
      readonly status: "verified";
      readonly fileName: string;
      readonly report: VerifiedProvenanceBundleSummary;
    }
  | {
      readonly status: "error";
      readonly action: "export" | "verify";
      readonly message: string;
    };

export const IDLE_DOCUMENT_PROVENANCE_BUNDLE: DocumentProvenanceBundleState = {
  status: "idle",
};

function toEntryMap(value: unknown): ReadonlyMap<string, unknown> | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return null;
  }
  return new Map<string, unknown>(Object.entries(value));
}

function readStr(
  map: ReadonlyMap<string, unknown>,
  key: string,
): string | null {
  const val = map.get(key);
  return typeof val === "string" ? val : null;
}

function readNum(
  map: ReadonlyMap<string, unknown>,
  key: string,
): number | null {
  const val = map.get(key);
  return typeof val === "number" && Number.isFinite(val) ? val : null;
}

function readBool(
  map: ReadonlyMap<string, unknown>,
  key: string,
): boolean | null {
  const val = map.get(key);
  return typeof val === "boolean" ? val : null;
}

function readStrArray(
  map: ReadonlyMap<string, unknown>,
  key: string,
): ReadonlyArray<string> | null {
  const val = map.get(key);
  if (!Array.isArray(val)) return null;
  const out: string[] = [];
  for (const item of val) {
    if (typeof item !== "string") return null;
    out.push(item);
  }
  return out;
}

function parseLogSummary(raw: unknown): VerifiedProvenanceLogSummary | null {
  const m = toEntryMap(raw);
  if (m === null) return null;
  const logId = readStr(m, "logId");
  const witnessedTreeSize = readNum(m, "witnessedTreeSize");
  const witnessedLogRoot = readStr(m, "witnessedLogRoot");
  const quorumTimestampUnixSeconds = readNum(m, "quorumTimestampUnixSeconds");
  const requiredWitnesses = readNum(m, "requiredWitnesses");
  const verifiedWitnessIds = readStrArray(m, "verifiedWitnessIds");
  const verifiedLeafCount = readNum(m, "verifiedLeafCount");
  if (
    logId === null ||
    witnessedTreeSize === null ||
    witnessedLogRoot === null ||
    quorumTimestampUnixSeconds === null ||
    requiredWitnesses === null ||
    verifiedWitnessIds === null ||
    verifiedLeafCount === null
  ) {
    return null;
  }
  return {
    logId,
    quorumTimestampUnixSeconds,
    requiredWitnesses,
    verifiedLeafCount,
    verifiedWitnessIds,
    witnessedLogRoot,
    witnessedTreeSize,
  };
}

function parseUpdateSummary(
  raw: unknown,
): VerifiedProvenanceUpdateSummary | null {
  const m = toEntryMap(raw);
  if (m === null) return null;
  const updateId = readStr(m, "updateId");
  const sequence = readNum(m, "sequence");
  const signedAt = readStr(m, "signedAt");
  const writerUserId = readStr(m, "writerUserId");
  const writerDeviceId = readStr(m, "writerDeviceId");
  const rawLabel = m.get("writerDeviceLabel");
  const writerDeviceLabel =
    typeof rawLabel === "string" ? rawLabel : rawLabel == null ? null : "";
  const writerKeyFingerprint = readStr(m, "writerKeyFingerprint");
  const contentKeyEpoch = readNum(m, "contentKeyEpoch");
  const transparencyLogId = readStr(m, "transparencyLogId");
  const transparencyLeafIndex = readNum(m, "transparencyLeafIndex");
  const witnessedUpperBoundUnixSeconds = readNum(
    m,
    "witnessedUpperBoundUnixSeconds",
  );
  const causalDependencyUpdateIds = readStrArray(
    m,
    "causalDependencyUpdateIds",
  );
  if (
    updateId === null ||
    sequence === null ||
    signedAt === null ||
    writerUserId === null ||
    writerDeviceId === null ||
    writerKeyFingerprint === null ||
    contentKeyEpoch === null ||
    transparencyLogId === null ||
    transparencyLeafIndex === null ||
    witnessedUpperBoundUnixSeconds === null ||
    causalDependencyUpdateIds === null
  ) {
    return null;
  }
  return {
    causalDependencyUpdateIds,
    contentKeyEpoch,
    sequence,
    signedAt,
    transparencyLeafIndex,
    transparencyLogId,
    updateId,
    witnessedUpperBoundUnixSeconds,
    writerDeviceId,
    writerDeviceLabel: writerDeviceLabel === "" ? null : writerDeviceLabel,
    writerKeyFingerprint,
    writerUserId,
  };
}

function parseContributorSummary(
  raw: unknown,
): VerifiedProvenanceContributorSummary | null {
  const m = toEntryMap(raw);
  if (m === null) return null;
  const writerUserId = readStr(m, "writerUserId");
  const writerKeyFingerprint = readStr(m, "writerKeyFingerprint");
  const authorUserIds = readStrArray(m, "authorUserIds");
  const spanCount = readNum(m, "spanCount");
  const opCount = readNum(m, "opCount");
  if (
    writerUserId === null ||
    writerKeyFingerprint === null ||
    authorUserIds === null ||
    spanCount === null ||
    opCount === null
  ) {
    return null;
  }
  return {
    authorUserIds,
    opCount,
    spanCount,
    writerKeyFingerprint,
    writerUserId,
  };
}

export function parseVerifiedProvenanceBundleReport(
  raw: unknown,
): VerifiedProvenanceBundleSummary | null {
  const m = toEntryMap(raw);
  if (m === null) return null;
  const documentId = readStr(m, "documentId");
  const organizationId = readStr(m, "organizationId");
  const apiOrigin = readStr(m, "apiOrigin");
  const exportedAt = readStr(m, "exportedAt");
  const usedEmbeddedTrustManifest = readBool(m, "usedEmbeddedTrustManifest");
  const verifiedLeafCount = readNum(m, "verifiedLeafCount");
  const replayedPeerCount = readNum(m, "replayedPeerCount");
  const replayedOpCount = readNum(m, "replayedOpCount");
  const rawLogs = m.get("logs");
  const rawUpdates = m.get("updates");
  const rawContributors = m.get("contributors");
  if (
    documentId === null ||
    organizationId === null ||
    apiOrigin === null ||
    exportedAt === null ||
    usedEmbeddedTrustManifest === null ||
    verifiedLeafCount === null ||
    replayedPeerCount === null ||
    replayedOpCount === null ||
    !Array.isArray(rawLogs) ||
    !Array.isArray(rawUpdates) ||
    !Array.isArray(rawContributors)
  ) {
    return null;
  }
  const logs: VerifiedProvenanceLogSummary[] = [];
  for (const item of rawLogs) {
    const parsed = parseLogSummary(item);
    if (parsed === null) return null;
    logs.push(parsed);
  }
  const updates: VerifiedProvenanceUpdateSummary[] = [];
  for (const item of rawUpdates) {
    const parsed = parseUpdateSummary(item);
    if (parsed === null) return null;
    updates.push(parsed);
  }
  const contributors: VerifiedProvenanceContributorSummary[] = [];
  for (const item of rawContributors) {
    const parsed = parseContributorSummary(item);
    if (parsed === null) return null;
    contributors.push(parsed);
  }
  return {
    apiOrigin,
    contributors,
    documentId,
    exportedAt,
    logs,
    organizationId,
    replayedOpCount,
    replayedPeerCount,
    updates,
    usedEmbeddedTrustManifest,
    verifiedLeafCount,
  };
}
