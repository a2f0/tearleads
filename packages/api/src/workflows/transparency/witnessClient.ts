import type { ApiDatabase } from "@tearleads/api-shared/postgres";
import type { TransparencyStoredWitnessCosignature } from "@tearleads/api-shared/schema";
import { verifyC2spCosignatureLine } from "@tearleads/crypto/transparency";
import {
  buildC2spAddCheckpointRequestBody,
  parseC2spTlogSizeBody,
} from "./c2spNote";
import type {
  TransparencyLogWitnessPolicyConfig,
  TransparencyWitnessTargetConfig,
} from "./config";
import {
  buildConsistencyProofFromTiles,
  requiredTilesForConsistencyProof,
} from "./tileEngine";
import { loadTransparencyTilesByCoordinates } from "./tileStore";

/** Matches `tearleads-core::transparency::freshness::MAX_CLOCK_SKEW_SECONDS`. */
export const TRANSPARENCY_WITNESS_MAX_CLOCK_SKEW_SECONDS = 300;
const MAX_WITNESS_RESPONSE_BYTES = 16_384;
const MAX_WITNESS_RESPONSE_LINES = 64;

export type WitnessFetchFn = (
  url: string,
  init: RequestInit,
) => Promise<Response>;

async function readBoundedResponseText(response: Response): Promise<string> {
  if (response.body === null) {
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.byteLength > MAX_WITNESS_RESPONSE_BYTES) {
      throw new Error(
        `Witness response exceeded ${MAX_WITNESS_RESPONSE_BYTES} bytes`,
      );
    }
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      totalBytes += value.byteLength;
      if (totalBytes > MAX_WITNESS_RESPONSE_BYTES) {
        await reader.cancel();
        throw new Error(
          `Witness response exceeded ${MAX_WITNESS_RESPONSE_BYTES} bytes`,
        );
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  const merged = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder("utf-8", { fatal: true }).decode(merged);
}

async function buildConsistencyProofForLog(
  db: ApiDatabase,
  logId: string,
  firstTreeSize: number,
  secondTreeSize: number,
): Promise<readonly string[]> {
  if (firstTreeSize === 0 || firstTreeSize === secondTreeSize) {
    return [];
  }
  const coords = requiredTilesForConsistencyProof(
    firstTreeSize,
    secondTreeSize,
  );
  const tiles = await loadTransparencyTilesByCoordinates(db, logId, coords);
  return buildConsistencyProofFromTiles(firstTreeSize, secondTreeSize, tiles);
}

async function parseVerifiedWitnessCosignature(input: {
  readonly bodyText: string;
  readonly minTimestampUnixSeconds?: number | undefined;
  readonly noteBody: string;
  readonly nowUnixSeconds: number;
  readonly witness: TransparencyWitnessTargetConfig;
}): Promise<TransparencyStoredWitnessCosignature> {
  const minFreshTs = Math.max(
    0,
    input.nowUnixSeconds - TRANSPARENCY_WITNESS_MAX_CLOCK_SKEW_SECONDS,
    input.minTimestampUnixSeconds ?? 0,
  );
  const maxFutureTs =
    input.nowUnixSeconds + TRANSPARENCY_WITNESS_MAX_CLOCK_SKEW_SECONDS;
  const lines = input.bodyText
    .split("\n")
    .filter((line) => line.length > 0)
    .slice(0, MAX_WITNESS_RESPONSE_LINES);

  let best: TransparencyStoredWitnessCosignature | null = null;
  let lastRefusal = "no cosignature lines returned";

  for (const line of lines) {
    const verified = await verifyC2spCosignatureLine({
      expectedWitnessId: input.witness.witnessId,
      line,
      noteBody: input.noteBody,
      witnessEd25519PublicKey: input.witness.ed25519PublicKey,
    });
    if (!verified.ok) {
      lastRefusal = `${verified.error.code}: ${verified.error.message}`;
      continue;
    }
    if (verified.value.timestampUnixSeconds > maxFutureTs) {
      lastRefusal = "witness cosignature timestamp exceeds allowed clock skew";
      continue;
    }
    if (verified.value.timestampUnixSeconds < minFreshTs) {
      lastRefusal =
        "witness cosignature timestamp is stale or older than stored cosignature";
      continue;
    }
    if (
      best === null ||
      verified.value.timestampUnixSeconds > best.timestampUnixSeconds
    ) {
      best = {
        algorithm: "ed25519-cosignature-v1",
        signature: verified.value.signatureBase64,
        timestampUnixSeconds: verified.value.timestampUnixSeconds,
        witnessId: verified.value.witnessId,
      };
    }
  }

  if (best === null) {
    throw new Error(
      `Witness '${input.witness.witnessId}' returned no valid cosignature (${lastRefusal})`,
    );
  }
  return best;
}

export interface WitnessFailureDetail {
  readonly reason: string;
  readonly witnessId: string;
}

export function quorumFreshnessFloor(
  cosignatures: readonly TransparencyStoredWitnessCosignature[],
  requiredWitnesses: number,
): number {
  if (cosignatures.length < requiredWitnesses || requiredWitnesses < 1) {
    return 0;
  }
  const sortedDesc = cosignatures
    .map((cosig) => cosig.timestampUnixSeconds)
    .sort((left, right) => right - left);
  return sortedDesc[requiredWitnesses - 1] ?? 0;
}

export async function submitToWitnessQuorum(input: {
  readonly db: ApiDatabase;
  readonly fetchFn: WitnessFetchFn;
  readonly initialOldSize: number;
  readonly logId: string;
  readonly minTimestampsByWitnessId: ReadonlyMap<string, number>;
  readonly noteBody: string;
  readonly nowUnixSeconds: number;
  readonly policy: TransparencyLogWitnessPolicyConfig;
  readonly signedNote: string;
  readonly treeSize: number;
}): Promise<{
  readonly verifiedCosignatures: TransparencyStoredWitnessCosignature[];
  readonly witnessFailures: WitnessFailureDetail[];
}> {
  const initialProofHex = await buildConsistencyProofForLog(
    input.db,
    input.logId,
    input.initialOldSize,
    input.treeSize,
  );
  const settled = await Promise.allSettled(
    input.policy.witnesses.map((witness) =>
      submitCheckpointToSingleWitness({
        db: input.db,
        fetchFn: input.fetchFn,
        initialOldSize: input.initialOldSize,
        initialProofHex,
        logId: input.logId,
        minTimestampUnixSeconds: input.minTimestampsByWitnessId.get(
          witness.witnessId,
        ),
        noteBody: input.noteBody,
        nowUnixSeconds: input.nowUnixSeconds,
        requestTimeoutMs: input.policy.requestTimeoutMs,
        signedNote: input.signedNote,
        treeSize: input.treeSize,
        witness,
      }),
    ),
  );
  const verifiedCosignatures: TransparencyStoredWitnessCosignature[] = [];
  const witnessFailures: WitnessFailureDetail[] = [];
  for (let index = 0; index < settled.length; index += 1) {
    const outcome = settled[index];
    const target = input.policy.witnesses[index];
    if (!outcome || !target) continue;
    if (outcome.status === "fulfilled") {
      verifiedCosignatures.push(outcome.value);
    } else {
      const reason =
        outcome.reason instanceof Error
          ? outcome.reason.message
          : String(outcome.reason);
      witnessFailures.push({ reason, witnessId: target.witnessId });
    }
  }
  return { verifiedCosignatures, witnessFailures };
}

/**
 * Submits one checkpoint to a single C2SP `tlog-witness` (`POST /add-checkpoint`),
 * handling `409 Conflict` (`text/x.tlog.size`) with one fresh consistency-proof
 * retry from height-8 tiles and authenticating the returned `cosignature/v1`
 * line via Rust `verifyC2spCosignatureLine`.
 */
async function submitCheckpointToSingleWitness(input: {
  readonly db: ApiDatabase;
  readonly fetchFn: WitnessFetchFn;
  readonly initialOldSize: number;
  readonly initialProofHex: readonly string[];
  readonly logId: string;
  readonly minTimestampUnixSeconds?: number | undefined;
  readonly noteBody: string;
  readonly nowUnixSeconds: number;
  readonly requestTimeoutMs: number;
  readonly signedNote: string;
  readonly treeSize: number;
  readonly witness: TransparencyWitnessTargetConfig;
}): Promise<TransparencyStoredWitnessCosignature> {
  // Called without a receiver: Cloudflare Workers' `fetch` throws
  // "Illegal invocation" when called as a method (`input.fetchFn(...)`).
  const { fetchFn } = input;
  const endpoint = `${input.witness.submissionUrl}/add-checkpoint`;
  const postAddCheckpoint = (oldSize: number, proofHex: readonly string[]) =>
    fetchFn(endpoint, {
      body: buildC2spAddCheckpointRequestBody(
        oldSize,
        proofHex,
        input.signedNote,
      ),
      headers: {
        "content-type": "text/plain; charset=utf-8",
      },
      method: "POST",
      redirect: "manual",
      signal: AbortSignal.timeout(input.requestTimeoutMs),
    });

  let response = await postAddCheckpoint(
    input.initialOldSize,
    input.initialProofHex,
  );

  if (response.status === 409) {
    const contentType = (
      response.headers.get("content-type") ?? ""
    ).toLowerCase();
    if (!contentType.startsWith("text/x.tlog.size")) {
      await response.body?.cancel();
      throw new Error(
        `Witness '${input.witness.witnessId}' returned 409 without text/x.tlog.size`,
      );
    }
    const witnessOldSize = parseC2spTlogSizeBody(
      await readBoundedResponseText(response),
    );
    if (witnessOldSize > input.treeSize) {
      throw new Error(
        `Witness '${input.witness.witnessId}' is ahead of log checkpoint (${witnessOldSize} > ${input.treeSize})`,
      );
    }
    if (witnessOldSize === input.initialOldSize) {
      throw new Error(
        `Witness '${input.witness.witnessId}' returned 409 for the same old size (${witnessOldSize})`,
      );
    }
    const retryProof = await buildConsistencyProofForLog(
      input.db,
      input.logId,
      witnessOldSize,
      input.treeSize,
    );
    response = await postAddCheckpoint(witnessOldSize, retryProof);
  }

  if (response.status !== 200) {
    await response.body?.cancel();
    throw new Error(
      `Witness '${input.witness.witnessId}' rejected checkpoint with HTTP ${response.status}`,
    );
  }

  const bodyText = await readBoundedResponseText(response);
  return parseVerifiedWitnessCosignature({
    bodyText,
    minTimestampUnixSeconds: input.minTimestampUnixSeconds,
    noteBody: input.noteBody,
    nowUnixSeconds: input.nowUnixSeconds,
    witness: input.witness,
  });
}
