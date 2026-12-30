import type { ApiDatabase } from "@tearleads/api-shared/postgres";
import {
  type TransparencyStoredCheckpoint,
  transparencyLogEntries,
  transparencyLogPendingLeaves,
  transparencyLogs,
} from "@tearleads/api-shared/schema";
import type { KnownTransparencyCheckpoints } from "@tearleads/validators/request";
import type {
  TransparencyCheckpointResponse,
  TransparencyInclusionProofEntry,
  TransparencyLogProofBundle,
  TransparencyProofEnvelope,
} from "@tearleads/validators/response";
import { and, eq, inArray } from "drizzle-orm";
import { isTransientDatabaseFailure } from "../../utils/databaseErrors";
import {
  type SignCheckpointFn,
  sequenceAndSignTransparencyLog,
} from "./checkpointSigner";
import {
  readTransparencySigningConfigFromEnv,
  type TransparencyLogSigningKeyConfig,
} from "./config";
import { TransparencyLogError } from "./readLog";
import {
  createQuarantinedLeafReporter,
  type SequenceFailureReporter,
} from "./sequenceSweep";
import {
  buildConsistencyProofFromTiles,
  buildInclusionProofFromTiles,
  requiredTilesForConsistencyProof,
  requiredTilesForInclusionProof,
  type StoredTransparencyTile,
  type TransparencyTileCoordinate,
  tileCoordinateKey,
} from "./tileEngine";
import { loadTransparencyTilesByCoordinates } from "./tileStore";

export const MAX_ENVELOPE_REQUIRED_LEAVES = 1_024;

export type SigningKeyResolver =
  | TransparencyLogSigningKeyConfig
  | (() => TransparencyLogSigningKeyConfig | undefined);

export interface TransparencyDrainGuard {
  drained: boolean;
}

export interface TransparencyDrainInput {
  readonly db: ApiDatabase;
  readonly drainGuard?: TransparencyDrainGuard | undefined;
  readonly now?: Date | undefined;
  readonly reportFailure?: SequenceFailureReporter | undefined;
  readonly signCheckpoint?: SignCheckpointFn | undefined;
  readonly signingKey?: SigningKeyResolver | undefined;
}

export interface BuildTransparencyProofEnvelopeInput
  extends TransparencyDrainInput {
  readonly knownCheckpoints?: KnownTransparencyCheckpoints | undefined;
  readonly logId: string;
  readonly requiredLeafHashes: readonly string[];
}

function toCheckpointWire(
  checkpoint: TransparencyStoredCheckpoint,
): TransparencyCheckpointResponse {
  return {
    ...checkpoint,
    witnessCosignatures: [...checkpoint.witnessCosignatures],
  };
}

function resolveFloorSize(
  knownSize: number | undefined,
  targetSize: number,
  genesisTreeSize: number,
): number {
  if (knownSize !== undefined && knownSize > 0) {
    return knownSize <= targetSize ? knownSize : 0;
  }
  return genesisTreeSize > 0 && genesisTreeSize <= targetSize
    ? genesisTreeSize
    : 0;
}

async function loadLogAndEntries(
  db: ApiDatabase,
  logId: string,
  uniqueLeafHashes: readonly string[],
) {
  const [log] = await db
    .select()
    .from(transparencyLogs)
    .where(eq(transparencyLogs.logId, logId))
    .limit(1);
  if (!log || log.status === "draft" || log.status === "aborted") {
    throw new TransparencyLogError("Transparency log not found", 404);
  }
  const entries =
    uniqueLeafHashes.length === 0
      ? []
      : await db
          .select({
            leafHash: transparencyLogEntries.leafHash,
            leafIndex: transparencyLogEntries.leafIndex,
            lineageHash: transparencyLogEntries.lineageHash,
            prevHash: transparencyLogEntries.prevHash,
          })
          .from(transparencyLogEntries)
          .where(
            and(
              eq(transparencyLogEntries.logId, log.logId),
              inArray(transparencyLogEntries.leafHash, [...uniqueLeafHashes]),
            ),
          );
  return { entries, log };
}

function collectTileCoordinates(input: {
  readonly currentSize: number;
  readonly leafIndices: readonly number[];
  readonly seenFloor: number;
  readonly witnessedFloor: number;
  readonly witnessedSize: number;
}): TransparencyTileCoordinate[] {
  const dedup = new Map<string, TransparencyTileCoordinate>();
  const add = (coords: readonly TransparencyTileCoordinate[]) => {
    for (const coord of coords) {
      dedup.set(tileCoordinateKey(coord), coord);
    }
  };
  if (input.witnessedSize > 0 && input.witnessedSize < input.currentSize) {
    add(
      requiredTilesForConsistencyProof(input.witnessedSize, input.currentSize),
    );
  }
  if (input.seenFloor > 0 && input.seenFloor < input.currentSize) {
    add(requiredTilesForConsistencyProof(input.seenFloor, input.currentSize));
  }
  if (input.witnessedFloor > 0 && input.witnessedFloor < input.witnessedSize) {
    add(
      requiredTilesForConsistencyProof(
        input.witnessedFloor,
        input.witnessedSize,
      ),
    );
  }
  for (const leafIndex of input.leafIndices) {
    add(requiredTilesForInclusionProof(leafIndex, input.currentSize));
  }
  return [...dedup.values()];
}

/**
 * Lazily resolves the ML-DSA-87 signing key for `logId` from explicit runtime
 * overrides or the memoized `TRANSPARENCY_LOG_SIGNING_CONFIG_JSON` reader so
 * read-your-writes draining avoids touching WASM at Worker startup and avoids
 * re-deriving keys on repeated drains.
 */
export function resolveTransparencySigningKey(
  logId: string,
  runtimeKeys?:
    | ReadonlyMap<string, TransparencyLogSigningKeyConfig>
    | undefined,
): TransparencyLogSigningKeyConfig | undefined {
  if (runtimeKeys !== undefined) {
    return runtimeKeys.get(logId);
  }
  return readTransparencySigningConfigFromEnv().get(logId);
}

interface ResolvedLeafEntry {
  readonly leafHash: string;
  readonly leafIndex: number;
  readonly lineageHash: string;
  readonly prevHash: string | null;
}

function resolveInputSigningKey(
  signingKey: SigningKeyResolver | undefined,
): TransparencyLogSigningKeyConfig | undefined {
  return typeof signingKey === "function" ? signingKey() : signingKey;
}

function needsTransparencyDrain(
  entries: readonly ResolvedLeafEntry[],
  uniqueHashes: readonly string[],
  log: typeof transparencyLogs.$inferSelect,
): boolean {
  return (
    entries.length < uniqueHashes.length ||
    entries.some((entry) => entry.leafIndex >= log.signedTreeSize) ||
    log.signedCheckpoint === null
  );
}

export async function drainTransparencyLogForEnvelope(
  input: TransparencyDrainInput,
  logId: string,
): Promise<boolean> {
  if (input.drainGuard?.drained) return false;
  try {
    const signingKey = resolveInputSigningKey(input.signingKey);
    if (input.drainGuard) input.drainGuard.drained = true;
    if (signingKey === undefined) return false;
    await sequenceAndSignTransparencyLog(input.db, {
      logId,
      ...(input.now === undefined ? {} : { now: input.now }),
      onQuarantinedLeaf: createQuarantinedLeafReporter(
        undefined,
        input.reportFailure,
      ),
      ...(input.signCheckpoint === undefined
        ? {}
        : { signCheckpoint: input.signCheckpoint }),
      signingKey,
    });
    return true;
  } catch (error) {
    if (isTransientDatabaseFailure(error)) throw error;
    throw new TransparencyLogError(
      "Transparency log sequencing or checkpoint signing failed",
      503,
      { cause: error },
    );
  }
}

async function loadAndDrainLogEntries(
  input: BuildTransparencyProofEnvelopeInput,
  uniqueHashes: readonly string[],
) {
  let { entries, log } = await loadLogAndEntries(
    input.db,
    input.logId,
    uniqueHashes,
  );
  if (log.witnessedCheckpoint === null) {
    throw new TransparencyLogError(
      "Transparency log has no witnessed checkpoint yet",
      503,
    );
  }
  if (
    log.status === "active" &&
    needsTransparencyDrain(entries, uniqueHashes, log) &&
    (await drainTransparencyLogForEnvelope(input, log.logId))
  ) {
    ({ entries, log } = await loadLogAndEntries(
      input.db,
      input.logId,
      uniqueHashes,
    ));
  }
  if (log.signedCheckpoint === null || log.witnessedCheckpoint === null) {
    throw new TransparencyLogError(
      log.witnessedCheckpoint === null
        ? "Transparency log has no witnessed checkpoint yet"
        : "Transparency log has no signed checkpoint yet",
      503,
    );
  }
  return {
    entries,
    log,
    signedCheckpoint: log.signedCheckpoint,
    witnessedCheckpoint: log.witnessedCheckpoint,
  };
}

async function classifyMissingLeavesError(
  db: ApiDatabase,
  logId: string,
  missingHashes: readonly string[],
  hasUnsignedSequencedLeaf: boolean,
): Promise<TransparencyLogError> {
  if (hasUnsignedSequencedLeaf) {
    return new TransparencyLogError(
      "Required transparency leaf is not yet signed in the log frontier",
      503,
    );
  }
  const [inFlightRow] = await db
    .select({ pendingSeq: transparencyLogPendingLeaves.pendingSeq })
    .from(transparencyLogPendingLeaves)
    .where(
      and(
        eq(transparencyLogPendingLeaves.logId, logId),
        inArray(transparencyLogPendingLeaves.status, ["pending", "sequenced"]),
        inArray(transparencyLogPendingLeaves.leafHash, [...missingHashes]),
      ),
    )
    .limit(1);
  if (inFlightRow !== undefined) {
    return new TransparencyLogError(
      "Required transparency leaf is still pending in the log queue",
      503,
    );
  }
  return new TransparencyLogError(
    "Required transparency leaf is not committed in the signed log frontier",
    409,
  );
}

async function resolveCommittedEntries(
  db: ApiDatabase,
  logId: string,
  uniqueHashes: readonly string[],
  entries: readonly ResolvedLeafEntry[],
  signedTreeSize: number,
  allowMissing409 = false,
): Promise<ResolvedLeafEntry[]> {
  const entryByHash = new Map(entries.map((entry) => [entry.leafHash, entry]));
  const resolvedEntries: ResolvedLeafEntry[] = [];
  const missingHashes: string[] = [];
  let hasUnsignedSequencedLeaf = false;

  for (const leafHash of uniqueHashes) {
    const entry = entryByHash.get(leafHash);
    if (entry === undefined) {
      missingHashes.push(leafHash);
    } else if (entry.leafIndex >= signedTreeSize) {
      hasUnsignedSequencedLeaf = true;
    } else {
      resolvedEntries.push(entry);
    }
  }
  if (missingHashes.length > 0 || hasUnsignedSequencedLeaf) {
    const classified = await classifyMissingLeavesError(
      db,
      logId,
      missingHashes,
      hasUnsignedSequencedLeaf,
    );
    if (!allowMissing409 || classified.status !== 409) {
      throw classified;
    }
  }
  resolvedEntries.sort((left, right) => left.leafIndex - right.leafIndex);
  return resolvedEntries;
}

function assembleProofBundle(input: {
  readonly currentSize: number;
  readonly logId: string;
  readonly resolvedEntries: readonly ResolvedLeafEntry[];
  readonly seenFloor: number;
  readonly signedCheckpoint: TransparencyStoredCheckpoint;
  readonly tiles: ReadonlyMap<string, StoredTransparencyTile>;
  readonly witnessedCheckpoint: TransparencyStoredCheckpoint;
  readonly witnessedFloor: number;
  readonly witnessedSize: number;
}): TransparencyLogProofBundle {
  const { currentSize, seenFloor, tiles, witnessedFloor, witnessedSize } =
    input;
  try {
    const witnessConsistencyProof =
      witnessedSize > 0 && witnessedSize < currentSize
        ? buildConsistencyProofFromTiles(witnessedSize, currentSize, tiles)
        : [];
    const clientConsistencyProof =
      seenFloor > 0 && seenFloor < currentSize
        ? buildConsistencyProofFromTiles(seenFloor, currentSize, tiles)
        : [];
    const clientWitnessConsistencyProof =
      witnessedFloor > 0 && witnessedFloor < witnessedSize
        ? buildConsistencyProofFromTiles(witnessedFloor, witnessedSize, tiles)
        : [];
    const inclusions: TransparencyInclusionProofEntry[] =
      input.resolvedEntries.map((entry) => ({
        auditPath: buildInclusionProofFromTiles(
          entry.leafIndex,
          currentSize,
          tiles,
        ),
        leafHash: entry.leafHash,
        leafIndex: entry.leafIndex,
        lineageHash: entry.lineageHash,
        prevHash: entry.prevHash,
      }));
    return {
      clientConsistencyProof,
      clientWitnessConsistencyProof,
      currentCheckpoint: toCheckpointWire(input.signedCheckpoint),
      inclusions,
      logId: input.logId,
      witnessConsistencyProof,
      witnessedCheckpoint: toCheckpointWire(input.witnessedCheckpoint),
    };
  } catch (error) {
    throw new TransparencyLogError(
      "Committed transparency tiles are incomplete for proof envelope",
      500,
      { cause: error },
    );
  }
}

/**
 * Builds a unified multi-log Gate 3 [`TransparencyProofEnvelope`] for `logId`,
 * draining pending leaves / unsigned frontiers for read-your-writes when
 * `signingKey` is supplied, and fetching all required height-8 Merkle tiles in
 * one batched database query.
 */
export async function buildTransparencyProofEnvelope(
  input: BuildTransparencyProofEnvelopeInput,
): Promise<TransparencyProofEnvelope> {
  const uniqueHashes = [...new Set(input.requiredLeafHashes)].sort();
  if (uniqueHashes.length > MAX_ENVELOPE_REQUIRED_LEAVES) {
    throw new TransparencyLogError(
      "Requested transparency leaf count exceeds proof envelope limit",
      400,
    );
  }

  const { entries, log, signedCheckpoint, witnessedCheckpoint } =
    await loadAndDrainLogEntries(input, uniqueHashes);
  const resolvedEntries = await resolveCommittedEntries(
    input.db,
    log.logId,
    uniqueHashes,
    entries,
    log.signedTreeSize,
  );

  const currentSize = log.signedTreeSize;
  const witnessedSize = log.witnessedTreeSize;
  const known = input.knownCheckpoints?.[log.logId];
  const seenFloor = resolveFloorSize(
    known?.seenTreeSize,
    currentSize,
    log.genesisTreeSize,
  );
  const witnessedFloor = resolveFloorSize(
    known?.witnessedTreeSize,
    witnessedSize,
    log.genesisTreeSize,
  );

  const requiredCoords = collectTileCoordinates({
    currentSize,
    leafIndices: resolvedEntries.map((entry) => entry.leafIndex),
    seenFloor,
    witnessedFloor,
    witnessedSize,
  });
  const tiles = await loadTransparencyTilesByCoordinates(
    input.db,
    log.logId,
    requiredCoords,
  );

  const bundle = assembleProofBundle({
    currentSize,
    logId: log.logId,
    resolvedEntries,
    seenFloor,
    signedCheckpoint,
    tiles,
    witnessedCheckpoint,
    witnessedFloor,
    witnessedSize,
  });
  return { logs: [bundle] };
}

/**
 * Drains and signs pending leaves for `logId` when a signing key is available,
 * fails closed with `503` if unwitnessed or any candidate leaf is still
 * pending/unsigned, and returns the subset committed in the signed frontier.
 */
export async function resolveCommittedTransparencyLeafHashes(
  input: Pick<
    BuildTransparencyProofEnvelopeInput,
    | "db"
    | "drainGuard"
    | "logId"
    | "now"
    | "reportFailure"
    | "requiredLeafHashes"
    | "signingKey"
  >,
): Promise<ReadonlySet<string>> {
  const uniqueHashes = [...new Set(input.requiredLeafHashes)].sort();
  if (uniqueHashes.length === 0) return new Set();
  const { entries, log } = await loadAndDrainLogEntries(input, uniqueHashes);
  const resolved = await resolveCommittedEntries(
    input.db,
    log.logId,
    uniqueHashes,
    entries,
    log.signedTreeSize,
    true,
  );
  return new Set(resolved.map((entry) => entry.leafHash));
}
