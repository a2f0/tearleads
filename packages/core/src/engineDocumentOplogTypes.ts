export interface EngineDocumentOpAttribution {
  readonly writerUserId: string;
  readonly writerKeyFingerprint: string;
  readonly authorityKind: string;
}

export interface EngineInspectFieldHistoryInput {
  readonly localId: string;
  readonly fieldKey: string;
  readonly appKind?: string;
  readonly stopIndex?: number;
}

export interface EngineFieldHistoryEntry {
  readonly opPeerId: string;
  readonly opCounter: number;
  readonly lamport: number;
  readonly committedAt: number;
  readonly deleted: boolean;
  readonly value: string | null;
  readonly writer: EngineDocumentOpAttribution | null;
}

export interface EngineInspectFieldHistoryResult {
  readonly localId: string;
  readonly fieldKey: string;
  readonly entries: ReadonlyArray<EngineFieldHistoryEntry>;
}

export interface EngineInspectRowHistoryInput {
  readonly localId: string;
  readonly rowId: string;
  readonly appKind?: string;
  readonly stopIndex?: number;
}

export interface EngineRowCellChange {
  readonly fieldKey: string;
  readonly deleted: boolean;
  readonly value: string | null;
}

export interface EngineRowHistoryEntry {
  readonly opPeerId: string;
  readonly opCounter: number;
  readonly lamport: number;
  readonly committedAt: number;
  readonly action: string;
  readonly cellChanges: ReadonlyArray<EngineRowCellChange>;
  readonly writer: EngineDocumentOpAttribution | null;
}

export interface EngineInspectRowHistoryResult {
  readonly localId: string;
  readonly rowId: string;
  readonly entries: ReadonlyArray<EngineRowHistoryEntry>;
}

export interface EngineInspectDeletedRegionsInput {
  readonly localId: string;
  readonly appKind?: string;
  readonly stopIndex?: number;
}

export interface EngineDeletedTextRegion {
  readonly text: string;
  readonly authorPeerId: string;
  readonly authorStartCounter: number;
  readonly authorEndCounter: number;
  readonly author: EngineDocumentOpAttribution | null;
  readonly deleterPeerId: string;
  readonly deleterCounter: number;
  readonly deleterCommittedAt: number;
  readonly deleter: EngineDocumentOpAttribution | null;
}

export interface EngineInspectDeletedRegionsResult {
  readonly localId: string;
  readonly regions: ReadonlyArray<EngineDeletedTextRegion>;
}

export interface EngineInspectDeletedRowsInput {
  readonly localId: string;
  readonly appKind?: string;
  readonly stopIndex?: number;
}

export interface EngineDeletedRowTombstone {
  readonly rowId: string;
  readonly fields: Readonly<Record<string, string>>;
  readonly createdBy: EngineDocumentOpAttribution | null;
  readonly deletedBy: EngineDocumentOpAttribution | null;
  readonly deletePeerId: string;
  readonly deleteCounter: number;
  readonly deletedAt: number;
}

export interface EngineInspectDeletedRowsResult {
  readonly localId: string;
  readonly rows: ReadonlyArray<EngineDeletedRowTombstone>;
}

export interface EngineVerifyProvenanceBundleInput {
  readonly bundleJson: string;
  readonly trustManifestJson?: string;
  readonly nowUnixSeconds?: number;
  readonly allowExpiredFreshness?: boolean;
}

export interface EngineVerifyProvenanceBundleResult {
  readonly reportJson: string;
}
