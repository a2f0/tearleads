import { expect, test } from "bun:test";
import { KeyingVerificationError } from "@tearleads/crypto";
import { createTestExecSql } from "@tearleads/test-utils";
import {
  containerKekWireLevel,
  isRejectedDecodedProjection,
} from "@tearleads/validators/response";
import { createParentProjection } from "../../../../test/helpers/data/containerFixtures";
import {
  decodeSingleContainerProjection,
  encodeSingleContainerProjection,
} from "../../../../test/helpers/data/heldBundleFixtures";
import {
  loadVerifiedManifestCitations,
  verifiedManifestBundleRows,
  writeVerifiedManifestBundlesInTransaction,
} from "../../persistence/verifiedManifestBundlePersistence";
import { containerTables } from "../../sqlite/schema";
import { verifiedManifestBundleTables } from "../../sqlite/schema/verifiedManifestBundleSchema";
import { getClientSQLitePersistenceRuntime } from "../../sqlite/sqlitePersistenceRuntime";
import { ensureSqlTables } from "../../sqlite/sqlSchema";
import {
  checkWithHeldBundleRecovery,
  verifyWithHeldBundleRecovery,
} from "./heldBundleRecovery";

test("verifyWithHeldBundleRecovery rejects uncited projections, drops refused KEK levels, and suppresses refused directories", async () => {
  const database = await createTestExecSql("held-citation-recovery");
  try {
    const parent = await createParentProjection();
    const base = parent.projection;
    const [kek0] = base.containerKeks;
    if (!kek0) throw new Error("Expected container KEK");

    // 1. Uncited projection refused by verifier MUST still be marked rejected so
    //    CitingProjectionCache evicts it instead of serving the tampered object.
    const uncited = decodeSingleContainerProjection(
      encodeSingleContainerProjection(base),
    );
    if (!uncited) throw new Error("Expected decoded uncited projection");
    await expect(
      verifyWithHeldBundleRecovery(
        { execSql: database.execSql, projection: uncited },
        async () => {
          throw new KeyingVerificationError("signature_mismatch", "tampered");
        },
      ),
    ).rejects.toBeInstanceOf(KeyingVerificationError);
    expect(isRejectedDecodedProjection(uncited)).toBe(true);

    // 2. Seed a verified KEK level row in SQLite.
    await ensureSqlTables(database.execSql, [
      ...containerTables,
      ...verifiedManifestBundleTables,
    ]);
    const heldLevel = containerKekWireLevel(kek0);
    const rows = await verifiedManifestBundleRows([
      { kekLevel: heldLevel, organizationId: base.organizationId },
    ]);
    const levelRow = rows[0];
    if (!levelRow) throw new Error("Expected KEK level row");
    const runtime = getClientSQLitePersistenceRuntime(database.execSql);
    await runtime.transaction((tx) =>
      writeVerifiedManifestBundlesInTransaction(
        tx,
        rows,
        "2026-01-01T00:00:00.000Z",
      ),
    );

    const target = {
      id: base.containerId,
      kind: "container" as const,
      listing: { organizationId: base.organizationId, parentId: null },
    };

    const dirStateHash = "d".repeat(64);
    const dirPayload = { ciphertext: "directory-dddd" };
    const directorySource = async () => [
      {
        directoryPayload: dirPayload,
        directoryState: {
          createdAt: "2026-01-01T00:00:00.000Z",
          encapsulationPublicKey: "pk",
          externalAuthority: null,
          grantCount: 0,
          grantRoot: "0".repeat(64),
          keyEpoch: 1,
          keyFingerprint: "a".repeat(64),
          memberCount: 1,
          memberEnvelopesRoot: "0".repeat(64),
          membershipMode: "projection" as const,
          membershipRoot: "0".repeat(64),
          payloadCiphertextHash: "e".repeat(64),
          prevStateHash: null,
          principalId: base.organizationId,
          principalType: "organization" as const,
          projectionRoot: "0".repeat(64),
          signature: "sig",
          signedAt: "2026-01-01T00:00:00.000Z",
          signerDeviceId: "root",
          signerUserId: parent.userId,
          signerUserKeyFingerprint: "f".repeat(64),
          stateHash: dirStateHash,
          version: 1,
        },
      },
    ];

    const beforeCitations = await loadVerifiedManifestCitations(
      database.execSql,
      target,
      undefined,
      directorySource,
    );
    expect(beforeCitations.length).toBeGreaterThanOrEqual(2);

    const withDir = {
      ...base,
      policyEvidence: {
        groups: [],
        organization: null,
        organizationPayloads: [
          {
            payload: dirPayload,
            reference: {
              keyEpoch: 1,
              keyFingerprint: "a".repeat(64),
              principalId: base.organizationId,
              principalType: "organization" as const,
              stateHash: dirStateHash,
              version: 1,
            },
          },
        ],
      },
    };
    const wire = encodeSingleContainerProjection(
      withDir,
      new Set(),
      (kek) => (kek === kek0 ? levelRow.manifestHash : null),
      new Set([dirStateHash]),
    );
    const citedProjection = decodeSingleContainerProjection(
      wire,
      new Map(),
      new Map([[levelRow.manifestHash, heldLevel]]),
      new Map([[dirStateHash, dirPayload]]),
    );
    if (!citedProjection) throw new Error("Expected decoded cited projection");

    await expect(
      verifyWithHeldBundleRecovery(
        { execSql: database.execSql, projection: citedProjection },
        async () => {
          throw new KeyingVerificationError(
            "hash_mismatch",
            "bad level or dir",
          );
        },
      ),
    ).rejects.toBeInstanceOf(KeyingVerificationError);

    expect(isRejectedDecodedProjection(citedProjection)).toBe(true);
    const remainingRows = await database.execSql(
      "SELECT manifest_hash FROM verified_access_manifest_bundles WHERE manifest_hash = ?",
      [levelRow.manifestHash],
    );
    expect(remainingRows).toEqual([]);

    // Refused directory state hash is no longer cited on subsequent reads.
    const afterCitations = await loadVerifiedManifestCitations(
      database.execSql,
      target,
      undefined,
      directorySource,
    );
    expect(
      afterCitations.some(
        (citation) =>
          "directoryState" in citation &&
          citation.directoryState.stateHash === dirStateHash,
      ),
    ).toBe(false);

    // Once a subsequent full verification carrying that directory succeeds,
    // the suppression clears (preventing permanent process-wide suppression).
    await verifyWithHeldBundleRecovery(
      { execSql: database.execSql, projection: withDir },
      async () => "ok",
    );
    const recoveredCitations = await loadVerifiedManifestCitations(
      database.execSql,
      target,
      undefined,
      directorySource,
    );
    expect(
      recoveredCitations.some(
        (citation) =>
          "directoryState" in citation &&
          citation.directoryState.stateHash === dirStateHash,
      ),
    ).toBe(true);

    // 3. checkWithHeldBundleRecovery rejects an uncited projection on failure
    //    and suppresses a held directory citation (and passing a check does
    //    not clear that suppression).
    const uncitedCheckProjection = { ...base };
    await expect(
      checkWithHeldBundleRecovery(
        { execSql: database.execSql, projection: uncitedCheckProjection },
        async () => {
          throw new Error("Document head mismatch");
        },
      ),
    ).rejects.toThrow("Document head mismatch");
    expect(isRejectedDecodedProjection(uncitedCheckProjection)).toBe(true);

    const dirOnlyWire = encodeSingleContainerProjection(
      withDir,
      new Set(),
      undefined,
      new Set([dirStateHash]),
    );
    const dirCited = decodeSingleContainerProjection(
      dirOnlyWire,
      new Map(),
      new Map(),
      new Map([[dirStateHash, dirPayload]]),
    );
    if (!dirCited) throw new Error("Expected dir-cited projection");
    await expect(
      checkWithHeldBundleRecovery(
        { execSql: database.execSql, projection: dirCited },
        async () => {
          throw new Error("Inconsistent policy evidence");
        },
      ),
    ).rejects.toThrow("Inconsistent policy evidence");
    expect(isRejectedDecodedProjection(dirCited)).toBe(true);
    await checkWithHeldBundleRecovery(
      { execSql: database.execSql, projection: withDir },
      async () => "ok",
    );
    const stillSuppressed = await loadVerifiedManifestCitations(
      database.execSql,
      target,
      undefined,
      directorySource,
    );
    expect(
      stillSuppressed.some(
        (citation) =>
          "directoryState" in citation &&
          citation.directoryState.stateHash === dirStateHash,
      ),
    ).toBe(false);
    // Clean up suppression via a full verification.
    await verifyWithHeldBundleRecovery(
      { execSql: database.execSql, projection: withDir },
      async () => "ok",
    );
  } finally {
    database.close();
  }
});
