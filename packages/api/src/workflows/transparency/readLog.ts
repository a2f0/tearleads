import type { ApiDatabase } from "@tearleads/api-shared/postgres";
import {
  type TransparencyStoredCheckpoint,
  transparencyLogEntries,
  transparencyLogs,
} from "@tearleads/api-shared/schema";
import {
  MAX_TRANSPARENCY_ENTRIES_LIMIT,
  type TransparencyConsistencyProofResponse,
  type TransparencyInclusionProofResponse,
  type TransparencyLogCheckpointResponse,
  type TransparencyMonitorEntriesResponse,
  type TransparencyMonitorEntryResponse,
  type TransparencyTileResponse,
} from "@tearleads/validators/response";
import { and, asc, eq, gte, lt } from "drizzle-orm";
import {
  resolveTransparencyMonitorScope,
  TransparencyMonitorPolicyIntegrityError,
} from "./monitorAccess";
import {
  buildConsistencyProofFromTiles,
  buildInclusionProofFromTiles,
  committedTileWidth,
  requiredTilesForConsistencyProof,
  requiredTilesForInclusionProof,
  type StoredTransparencyTile,
  sliceTileHashesHex,
  type TransparencyTileCoordinate,
  tileCoordinateKey,
} from "./tileEngine";
import { loadTransparencyTilesByCoordinates } from "./tileStore";

const DEFAULT_TRANSPARENCY_ENTRIES_LIMIT = 64;

export class TransparencyLogError extends Error {
  constructor(
    message: string,
    readonly status: 400 | 404 | 409 | 500 | 503,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "TransparencyLogError";
  }
}

async function loadReadableLog(db: ApiDatabase, logId: string) {
  const [row] = await db
    .select()
    .from(transparencyLogs)
    .where(eq(transparencyLogs.logId, logId))
    .limit(1);
  if (!row || row.status === "draft" || row.status === "aborted") {
    throw new TransparencyLogError("Transparency log not found", 404);
  }
  return { ...row, status: row.status };
}

function cloneStoredCheckpoint(
  checkpoint: TransparencyStoredCheckpoint | null,
): TransparencyLogCheckpointResponse["signedCheckpoint"] {
  return checkpoint
    ? {
        ...checkpoint,
        witnessCosignatures: [...checkpoint.witnessCosignatures],
      }
    : null;
}

async function loadLogWithinSignedFrontier(
  db: ApiDatabase,
  logId: string,
  requestedTreeSize: number,
) {
  const log = await loadReadableLog(db, logId);
  if (requestedTreeSize > log.signedTreeSize) {
    throw new TransparencyLogError(
      "Requested tree size exceeds signed transparency log frontier",
      404,
    );
  }
  return log;
}

async function buildProofFromRequiredTiles(
  db: ApiDatabase,
  logId: string,
  requiredCoords: readonly TransparencyTileCoordinate[],
  buildProof: (tiles: ReadonlyMap<string, StoredTransparencyTile>) => string[],
  proofKind: "consistency" | "inclusion",
): Promise<string[]> {
  const tiles = await loadTransparencyTilesByCoordinates(
    db,
    logId,
    requiredCoords,
  );
  try {
    return buildProof(tiles);
  } catch {
    throw new TransparencyLogError(
      `Committed transparency tiles are incomplete for ${proofKind} proof`,
      500,
    );
  }
}

export async function runGetTransparencyCheckpointWorkflow(
  db: ApiDatabase,
  logId: string,
): Promise<TransparencyLogCheckpointResponse> {
  const log = await loadReadableLog(db, logId);
  return {
    c2spLogVkey: log.c2spLogVkey,
    genesisLogRoot: log.genesisLogRoot,
    genesisTreeSize: log.genesisTreeSize,
    logId: log.logId,
    logKeyFingerprint: log.logKeyFingerprint,
    sequencedTreeSize: log.sequencedTreeSize,
    signedCheckpoint: cloneStoredCheckpoint(log.signedCheckpoint),
    signedTreeSize: log.signedTreeSize,
    sourceCheckpoint: log.sourceCheckpoint ?? null,
    status: log.status,
    witnessedAt: log.witnessedAt ? log.witnessedAt.toISOString() : null,
    witnessedCheckpoint: cloneStoredCheckpoint(log.witnessedCheckpoint),
    witnessedTreeSize: log.witnessedTreeSize,
  };
}

export interface GetTransparencyTileInput {
  readonly logId: string;
  readonly tileIndex: number;
  readonly tileLevel: number;
  readonly width?: number | undefined;
}

export interface GetTransparencyInclusionProofInput {
  readonly leafHash?: string | undefined;
  readonly leafIndex?: number | undefined;
  readonly logId: string;
  readonly treeSize: number;
}

export interface GetTransparencyConsistencyProofInput {
  readonly first: number;
  readonly logId: string;
  readonly second: number;
}

export interface ListTransparencyEntriesInput {
  readonly callerUserId: string;
  readonly limit?: number | undefined;
  readonly logId: string;
  readonly start?: number | undefined;
}

export async function runGetTransparencyTileWorkflow(
  db: ApiDatabase,
  input: GetTransparencyTileInput,
): Promise<TransparencyTileResponse> {
  const log = await loadReadableLog(db, input.logId);
  const maxWidth = committedTileWidth(
    log.signedTreeSize,
    input.tileLevel,
    input.tileIndex,
  );
  if (maxWidth === 0) {
    throw new TransparencyLogError("Transparency tile not found", 404);
  }
  const effectiveWidth = input.width ?? maxWidth;
  if (effectiveWidth > maxWidth) {
    throw new TransparencyLogError(
      "Transparency tile width not committed",
      404,
    );
  }

  const tileCoord: TransparencyTileCoordinate = {
    tileIndex: input.tileIndex,
    tileLevel: input.tileLevel,
  };
  const tiles = await loadTransparencyTilesByCoordinates(db, log.logId, [
    tileCoord,
  ]);
  const tile = tiles.get(tileCoordinateKey(tileCoord));

  if (!tile || tile.tileWidth < effectiveWidth) {
    throw new TransparencyLogError(
      "Committed transparency tile is missing or incomplete",
      500,
    );
  }

  return {
    hashesHex: sliceTileHashesHex(tile, effectiveWidth),
    logId: log.logId,
    tileIndex: tile.tileIndex,
    tileLevel: tile.tileLevel,
    tileWidth: effectiveWidth,
  };
}

async function queryInclusionTargetEntry(
  db: ApiDatabase,
  logId: string,
  predicate: ReturnType<typeof eq>,
): Promise<
  { readonly leafHash: string; readonly leafIndex: number } | undefined
> {
  const [entry] = await db
    .select({
      leafHash: transparencyLogEntries.leafHash,
      leafIndex: transparencyLogEntries.leafIndex,
    })
    .from(transparencyLogEntries)
    .where(and(eq(transparencyLogEntries.logId, logId), predicate))
    .limit(1);
  return entry;
}

async function loadInclusionTargetEntry(
  db: ApiDatabase,
  logId: string,
  input: GetTransparencyInclusionProofInput,
): Promise<{ readonly leafHash: string; readonly leafIndex: number }> {
  if (input.leafHash !== undefined) {
    const entry = await queryInclusionTargetEntry(
      db,
      logId,
      eq(transparencyLogEntries.leafHash, input.leafHash),
    );
    if (!entry || entry.leafIndex >= input.treeSize) {
      throw new TransparencyLogError(
        "Transparency leaf not found in requested tree size",
        404,
      );
    }
    return entry;
  }
  if (input.leafIndex === undefined || input.leafIndex >= input.treeSize) {
    throw new TransparencyLogError(
      "Transparency leaf index out of bounds",
      400,
    );
  }
  const entry = await queryInclusionTargetEntry(
    db,
    logId,
    eq(transparencyLogEntries.leafIndex, input.leafIndex),
  );
  if (entry) {
    return entry;
  }
  throw new TransparencyLogError(
    "Committed transparency log entry is missing",
    500,
  );
}

export async function runGetTransparencyInclusionProofWorkflow(
  db: ApiDatabase,
  input: GetTransparencyInclusionProofInput,
): Promise<TransparencyInclusionProofResponse> {
  const log = await loadLogWithinSignedFrontier(
    db,
    input.logId,
    input.treeSize,
  );
  const { leafHash, leafIndex } = await loadInclusionTargetEntry(
    db,
    log.logId,
    input,
  );
  const auditPath = await buildProofFromRequiredTiles(
    db,
    log.logId,
    requiredTilesForInclusionProof(leafIndex, input.treeSize),
    (tiles) => buildInclusionProofFromTiles(leafIndex, input.treeSize, tiles),
    "inclusion",
  );

  return {
    auditPath,
    leafHash,
    leafIndex,
    logId: log.logId,
    treeSize: input.treeSize,
  };
}

export async function runGetTransparencyConsistencyProofWorkflow(
  db: ApiDatabase,
  input: GetTransparencyConsistencyProofInput,
): Promise<TransparencyConsistencyProofResponse> {
  const log = await loadLogWithinSignedFrontier(db, input.logId, input.second);
  const nodeHashes = await buildProofFromRequiredTiles(
    db,
    log.logId,
    requiredTilesForConsistencyProof(input.first, input.second),
    (tiles) => buildConsistencyProofFromTiles(input.first, input.second, tiles),
    "consistency",
  );

  return {
    firstTreeSize: input.first,
    logId: log.logId,
    nodeHashes,
    secondTreeSize: input.second,
  };
}

type StoredTransparencyEntryRow = typeof transparencyLogEntries.$inferSelect;

function collectContiguousPageSubjects(
  rows: readonly StoredTransparencyEntryRow[],
  startIndex: number,
  expectedCount: number,
): {
  readonly pageOrganizationIds: Set<string>;
  readonly pageUserIds: Set<string>;
} {
  if (rows.length !== expectedCount) {
    throw new TransparencyLogError(
      "Committed transparency log entries are non-contiguous",
      500,
    );
  }
  const pageOrganizationIds = new Set<string>();
  const pageUserIds = new Set<string>();
  for (let index = 0; index < rows.length; index += 1) {
    const row = rows[index];
    if (!row || row.leafIndex !== startIndex + index) {
      throw new TransparencyLogError(
        "Committed transparency log entries are non-contiguous",
        500,
      );
    }
    if (row.organizationId !== null) {
      pageOrganizationIds.add(row.organizationId);
    }
    if (row.userId !== null) {
      pageUserIds.add(row.userId);
    }
  }
  return { pageOrganizationIds, pageUserIds };
}

function projectMonitorEntry(
  row: StoredTransparencyEntryRow,
  authorizedOrganizationIds: ReadonlySet<string>,
  authorizedUserIds: ReadonlySet<string>,
): TransparencyMonitorEntryResponse {
  const isAuthorized =
    (row.organizationId !== null &&
      authorizedOrganizationIds.has(row.organizationId)) ||
    (row.userId !== null && authorizedUserIds.has(row.userId));
  if (!isAuthorized) {
    return {
      leafHash: row.leafHash,
      leafIndex: row.leafIndex,
      visible: false,
    };
  }
  return {
    canonicalLeafJson: row.canonicalLeafJson,
    isTerminal: row.isTerminal,
    leafHash: row.leafHash,
    leafIndex: row.leafIndex,
    leafKind: row.leafKind,
    lineageHash: row.lineageHash,
    objectKey: row.objectKey,
    prevHash: row.prevHash,
    sequencedAt: row.sequencedAt.toISOString(),
    visible: true,
  };
}

export async function runListTransparencyEntriesWorkflow(
  db: ApiDatabase,
  input: ListTransparencyEntriesInput,
): Promise<TransparencyMonitorEntriesResponse> {
  const log = await loadReadableLog(db, input.logId);
  const startIndex = input.start ?? 0;
  const limit = Math.min(
    input.limit ?? DEFAULT_TRANSPARENCY_ENTRIES_LIMIT,
    MAX_TRANSPARENCY_ENTRIES_LIMIT,
  );
  const treeSize = log.signedTreeSize;

  if (startIndex >= treeSize) {
    return {
      entries: [],
      hasMore: false,
      logId: log.logId,
      nextStartIndex: null,
      startIndex,
      treeSize,
      twoFactorWithheldOrganizationIds: [],
    };
  }

  const endExclusive = Math.min(treeSize, startIndex + limit);
  const rows = await db
    .select()
    .from(transparencyLogEntries)
    .where(
      and(
        eq(transparencyLogEntries.logId, log.logId),
        gte(transparencyLogEntries.leafIndex, startIndex),
        lt(transparencyLogEntries.leafIndex, endExclusive),
      ),
    )
    .orderBy(asc(transparencyLogEntries.leafIndex));

  const { pageOrganizationIds, pageUserIds } = collectContiguousPageSubjects(
    rows,
    startIndex,
    endExclusive - startIndex,
  );
  let scope: Awaited<ReturnType<typeof resolveTransparencyMonitorScope>>;
  try {
    scope = await db.transaction(
      (tx) =>
        resolveTransparencyMonitorScope({
          callerUserId: input.callerUserId,
          executor: tx,
          pageOrganizationIds,
          pageUserIds,
        }),
      { accessMode: "read only", isolationLevel: "repeatable read" },
    );
  } catch (error) {
    if (error instanceof TransparencyMonitorPolicyIntegrityError) {
      throw new TransparencyLogError(error.message, 409);
    }
    throw error;
  }

  const hasMore = endExclusive < treeSize;
  return {
    entries: rows.map((row) =>
      projectMonitorEntry(
        row,
        scope.authorizedOrganizationIds,
        scope.authorizedUserIds,
      ),
    ),
    hasMore,
    logId: log.logId,
    nextStartIndex: hasMore ? endExclusive : null,
    startIndex,
    treeSize,
    twoFactorWithheldOrganizationIds: [
      ...scope.twoFactorWithheldOrganizationIds,
    ],
  };
}
