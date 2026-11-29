import { KeyingVerificationError } from "@tearleads/crypto";
import {
  acceptDecodedProjection,
  heldBundlesUsedBy,
  heldDirectoriesUsedBy,
  heldKekLevelsUsedBy,
  rejectDecodedProjection,
} from "@tearleads/validators/response";
import {
  dropHeldManifestBundles,
  releaseHeldDirectoryCitations,
  suppressHeldCitations,
  suppressHeldDirectoryCitations,
} from "../../persistence/verifiedManifestBundlePersistence";
import { ProjectionDependencyUnavailableError } from "../../shared/dependencyUnavailable";
import type { ExecSql } from "../../sqlite/sqlSchema";

/**
 * Runs a projection verification whose projection may have taken bundles
 * from this device's citation store. A store row is never verifier trust
 * input, but a wrong one (such as a seeded authored bundle) would otherwise
 * fail every read that cites it. When such a projection fails to verify (or
 * a dependency it names, such as its signer, is unavailable), the
 * cited rows are dropped (only those still holding the exact bytes cited, and
 * only while the request is current) and the projection is marked refused so
 * no cache serves it again: the next read fetches those bundles from the
 * server and its verification decides. The refusal itself is reported
 * unchanged, so a failure in freshly served evidence keeps its meaning.
 */
interface HeldBundleRecoveryInput {
  readonly execSql: ExecSql;
  readonly projection: object;
  readonly stillCurrent?: (() => boolean) | undefined;
}

export function verifyWithHeldBundleRecovery<T>(
  input: HeldBundleRecoveryInput,
  verify: () => Promise<T>,
): Promise<T> {
  return runWithHeldBundleRecovery(
    input,
    verify,
    (error) =>
      error instanceof KeyingVerificationError ||
      error instanceof ProjectionDependencyUnavailableError,
    true,
  );
}

/**
 * The same recovery for a pure consistency check on a projection that runs
 * before verification (such as adoption scope/signer or a document head's
 * hashes before a queued write): any refusal marks the projection rejected so
 * caches evict it, and drops/suppresses any held citations it took.
 */
export function checkWithHeldBundleRecovery<T>(
  input: HeldBundleRecoveryInput,
  check: () => Promise<T>,
): Promise<T> {
  return runWithHeldBundleRecovery(input, check, () => true, false);
}

async function recoverRefusedProjection(
  input: HeldBundleRecoveryInput,
): Promise<void> {
  // Always reject the refused projection — even when uncited — so caches
  // such as CitingProjectionCache evict tampered/unusable responses.
  rejectDecodedProjection(input.projection);
  const held = heldBundlesUsedBy(input.projection);
  const heldLevels = heldKekLevelsUsedBy(input.projection);
  const heldDirectories = heldDirectoriesUsedBy(input.projection);
  if (heldDirectories.length > 0) {
    // Directory payloads live in policy bundles rather than the manifest
    // cache; stop citing these state hashes (bounded FIFO) until a subsequent
    // verification succeeds so reads fetch them inline from the server.
    suppressHeldDirectoryCitations(
      heldDirectories.map((entry) => entry.stateHash),
    );
  }
  if (held.length === 0 && heldLevels.length === 0) return;
  const release = suppressHeldCitations([
    ...held.map((bundle) => bundle.manifestHash),
    ...heldLevels.map((entry) => entry.levelDigest),
  ]);
  const dropped = await dropHeldManifestBundles(
    input.execSql,
    held,
    input.stillCurrent,
    heldLevels,
  ).catch(() => false);
  if (dropped) release();
}

function readProperty(value: unknown, key: string): unknown {
  return typeof value === "object" && value !== null
    ? Reflect.get(value, key)
    : undefined;
}

function directoryStateHashesInProjection(projection: object): string[] {
  const hashes = new Set(
    heldDirectoriesUsedBy(projection).map((entry) => entry.stateHash),
  );
  const orgPayloads = readProperty(
    readProperty(projection, "policyEvidence"),
    "organizationPayloads",
  );
  if (!Array.isArray(orgPayloads)) return [...hashes];
  for (const entry of orgPayloads) {
    const stateHash = readProperty(
      readProperty(entry, "reference"),
      "stateHash",
    );
    if (typeof stateHash === "string") hashes.add(stateHash);
  }
  return [...hashes];
}

async function runWithHeldBundleRecovery<T>(
  input: HeldBundleRecoveryInput,
  run: () => Promise<T>,
  recovers: (error: unknown) => boolean,
  verifies: boolean,
): Promise<T> {
  try {
    const result = await run();
    // Only a full, current verification vouches for every held byte it used;
    // a consistency check covers one bundle and accepts nothing.
    if (verifies && input.stillCurrent?.() !== false) {
      acceptDecodedProjection(input.projection);
      releaseHeldDirectoryCitations(
        directoryStateHashesInProjection(input.projection),
      );
    }
    return result;
  } catch (error) {
    // A superseded request changes no shared cache state.
    if (input.stillCurrent?.() !== false && recovers(error)) {
      await recoverRefusedProjection(input);
    }
    throw error;
  }
}
