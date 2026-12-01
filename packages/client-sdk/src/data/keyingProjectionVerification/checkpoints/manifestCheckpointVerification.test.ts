import { expect, test } from "bun:test";
import {
  type AccessManifestCheckpoint,
  type AnyVerifiedAccessManifest,
  KeyingVerificationError,
  type VerifiedAccessManifestCheckpointEvidence,
} from "@tearleads/crypto";
import { createTestExecSql } from "@tearleads/test-utils";
import type { AccessManifestBundleWireResponse } from "@tearleads/validators/response";
import { observeClientSqlStatements } from "../../sqlite/sqlSchema";
import { enforceAccessManifestCheckpoints } from "./accessManifestCheckpointEnforcement";
import {
  preloadLocalAccessManifestCheckpoints,
  verifyCachedManifestCheckpoint,
} from "./manifestCheckpointVerification";

const ORG = "org-preload-1";

function hashFor(seed: string): string {
  return seed.padEnd(64, "0").slice(0, 64);
}

function wireBundle(
  objectId: string,
  epoch: number,
  manifestHash: string,
): AccessManifestBundleWireResponse {
  return {
    event: {
      body: {},
      event: {},
      eventHash: hashFor(`ev-${objectId}-${epoch}`),
    },
    manifest: {
      epoch,
      objectId,
      objectKind: "container",
      organizationId: ORG,
      previousManifestHash: null,
    },
    manifestHash,
    state: {},
  } as unknown as AccessManifestBundleWireResponse;
}

function verifiedEvidence(
  objectId: string,
  epoch: number,
  manifestHash: string,
): VerifiedAccessManifestCheckpointEvidence {
  return {
    checkpoint: {
      epoch,
      manifestHash,
      objectId,
      objectKind: "container",
      organizationId: ORG,
    },
    manifest: {
      epoch,
      objectId,
      objectKind: "container",
      organizationId: ORG,
      previousManifestHash: null,
    },
    manifestHash,
  } as unknown as VerifiedAccessManifestCheckpointEvidence;
}

test("preloadLocalAccessManifestCheckpoints loads stored pins in one query and rejects rolled-back manifests without per-hop SQL reads", async () => {
  const { close, execSql } = await createTestExecSql("preload-manifest-pins");
  try {
    const pinnedHead = verifiedEvidence(
      "c-pinned",
      3,
      hashFor("pin-c1-e3"),
    ) as unknown as AnyVerifiedAccessManifest;
    await enforceAccessManifestCheckpoints({
      execSql,
      policies: [],
      verifiedHeads: [pinnedHead],
      verifiedManifests: [pinnedHead],
    });

    const localCheckpoints = new Map<string, AccessManifestCheckpoint | null>();
    await preloadLocalAccessManifestCheckpoints({
      bundles: [
        wireBundle("c-pinned", 2, hashFor("rollback-c1-e2")),
        wireBundle("c-unseen", 1, hashFor("fresh-c2-e1")),
      ],
      execSql,
      localCheckpoints,
    });

    const observedDuringVerify: string[] = [];
    const dispose = observeClientSqlStatements((stmt) => {
      observedDuringVerify.push(stmt.sql);
    });
    try {
      // Unseen object passes with zero SQLite queries during verification.
      await verifyCachedManifestCheckpoint({
        current: verifiedEvidence("c-unseen", 1, hashFor("fresh-c2-e1")),
        execSql,
        localCheckpoints,
        verifiedManifests: new Map(),
      });

      // Rolled-back manifest (epoch 2 < pinned epoch 3) is rejected from the preloaded pin.
      let thrown: unknown;
      try {
        await verifyCachedManifestCheckpoint({
          current: verifiedEvidence("c-pinned", 2, hashFor("rollback-c1-e2")),
          execSql,
          localCheckpoints,
          verifiedManifests: new Map(),
        });
      } catch (error) {
        thrown = error;
      }
      expect(thrown).toBeInstanceOf(KeyingVerificationError);
      expect((thrown as KeyingVerificationError).code).toBe("hash_mismatch");
      expect(observedDuringVerify).toEqual([]);
    } finally {
      dispose();
    }
  } finally {
    await close();
  }
});
