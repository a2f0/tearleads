import { expect, test } from "bun:test";
import type { VerifiedContainerAccessManifest } from "@tearleads/crypto";
import { createTestExecSql } from "@tearleads/test-utils";
import { DOCUMENT_NOT_FOUND_ERROR_CODE } from "@tearleads/validators/response";
import { createContainerRevokeManifestFixture } from "../../../../test/helpers/data/containerFixtures";
import { fixtureHash } from "../../../../test/helpers/data/documentFixtures";
import {
  createDocumentPurgeProof,
  syncAfterDocumentNotFound,
} from "../../../../test/helpers/workflows/documentPurge";
import { createMaterializedSyncFixture } from "../../../../test/helpers/workflows/materializedSyncFixture";
import { verifyDocumentWriterProjection } from "../../../data/keyingProjectionVerification";
import { enforceAccessManifestCheckpoints } from "../../../data/keyingProjectionVerification/checkpoints/accessManifestCheckpointEnforcement";
import { KeyingCheckpointRepository } from "../../../data/persistence/keyingCheckpoints/keyingCheckpointRepository";
import { openPrincipalPolicyBundleReader } from "../../../data/persistence/principalPolicy/principalPolicyBundleRepository";

test("syncRemoteDocument notifies when submit returns coded document 404", async () => {
  const fixture = await createMaterializedSyncFixture();
  const { author, resolveProjectionUserKey, writerProjection } = fixture;
  const deletedDocumentIds: string[] = [];
  const reportedErrors: string[] = [];
  const message = "Document not found";
  const { close, execSql } = await createTestExecSql("deleted-document-sync");
  try {
    const purgeProof = await createDocumentPurgeProof(author, writerProjection);

    const synced = await syncAfterDocumentNotFound(
      fixture,
      execSql,
      {
        code: DOCUMENT_NOT_FOUND_ERROR_CODE,
        endpoint: "submit",
        getDocumentPurgeProof: async () => purgeProof,
        message,
        report: () => {
          reportedErrors.push(message);
        },
      },
      {
        onRemoteDocumentDeleted: async ({ commitPurgeProof, documentId }) => {
          if (!commitPurgeProof) {
            throw new Error("Expected a verified purge-proof commit");
          }
          await commitPurgeProof(execSql);
          deletedDocumentIds.push(documentId);
        },
      },
    );

    expect(synced).toBeNull();
    expect(deletedDocumentIds).toEqual([writerProjection.documentId]);
    expect(reportedErrors).toEqual([]);
    await expect(
      verifyDocumentWriterProjection({
        execSql,
        openPrincipalPolicyBundleReader,
        projection: writerProjection,
        resolveUserKey: resolveProjectionUserKey,
      }),
    ).rejects.toMatchObject({ code: "rollback" });
  } finally {
    close();
  }
});

test("purge citing a pre-revocation head withholds deletion without an integrity claim", async () => {
  const fixture = await createMaterializedSyncFixture();
  const { author, projection, signingPublicKey, writerProjection } = fixture;
  const purgeContainerManifest = projection.path.at(-1);
  if (!purgeContainerManifest) {
    throw new Error("Expected purge container projection");
  }
  const newerContainerManifest = await createContainerRevokeManifestFixture({
    author,
    containerId: projection.containerId,
    containerKeyEpochId: "container-key-epoch-after-purge",
    eventId: "container-revoke-after-document-purge",
    keyringHash: await fixtureHash("purge-newer-container-keyring"),
    organizationId: projection.organizationId,
    predecessorBridgeHash: await fixtureHash(
      "purge-newer-container-predecessor-bridge",
    ),
    previousManifest:
      purgeContainerManifest as unknown as VerifiedContainerAccessManifest,
    signingPublicKey,
    subjectId: author.signerUserId,
    subjectType: "user",
  });
  // A stale signer can still sign against the old head. The client cannot
  // distinguish that from a genuine earlier purge, so it must withhold deletion.
  const purgeProof = await createDocumentPurgeProof(author, writerProjection);
  const deletedDocumentIds: string[] = [];
  const { close, execSql } = await createTestExecSql(
    "purge-proof-newer-container-checkpoint",
  );

  try {
    await enforceAccessManifestCheckpoints({
      execSql,
      policies: [],
      verifiedHeads: [newerContainerManifest],
      verifiedManifests: [newerContainerManifest],
    });

    let proofFetches = 0;
    await expect(
      syncAfterDocumentNotFound(
        fixture,
        execSql,
        {
          code: DOCUMENT_NOT_FOUND_ERROR_CODE,
          endpoint: "projection",
          getDocumentPurgeProof: async (_documentId, options) => {
            proofFetches += 1;
            expect(options).toBeUndefined();
            return purgeProof;
          },
          message: "Document not found",
        },
        {
          onRemoteDocumentDeleted: ({ documentId }) => {
            deletedDocumentIds.push(documentId);
          },
        },
      ),
    ).rejects.toMatchObject({ name: "ProjectionDependencyUnavailableError" });

    expect(proofFetches).toBe(1);
    expect(deletedDocumentIds).toEqual([]);
    await expect(
      new KeyingCheckpointRepository(execSql).loadAccessManifestCheckpoint(
        "container",
        projection.organizationId,
        projection.containerId,
      ),
    ).resolves.toMatchObject({
      epoch: newerContainerManifest.state.epoch,
      manifestHash: newerContainerManifest.manifestHash,
    });
  } finally {
    close();
  }
});

test("syncRemoteDocument authenticates an initial purge proof before disclosing checkpoints", async () => {
  const fixture = await createMaterializedSyncFixture();
  const deletedDocumentIds: string[] = [];
  const { close, execSql } = await createTestExecSql(
    "invalid-purge-proof-sync",
  );
  const purgeProof = await createDocumentPurgeProof(
    fixture.author,
    fixture.writerProjection,
  );
  const missingPolicyReference = {
    keyEpoch: 1,
    keyFingerprint: await fixtureHash("missing-purge-policy-key"),
    principalId: "missing-purge-policy",
    principalType: "group" as const,
    stateHash: await fixtureHash("missing-purge-policy-state"),
    version: 1,
  };
  const substitutedContainerPath = purgeProof.authorizingContainerPath.map(
    (bundle, index, path) =>
      index === path.length - 1
        ? {
            ...bundle,
            manifest: {
              ...bundle.manifest,
              referencedPrincipalHeads: [missingPolicyReference],
            },
            state: {
              ...bundle.state,
              containerId: "server-substituted-container",
              referencedPrincipalHeads: [missingPolicyReference],
            },
          }
        : bundle,
  );
  const proofRequests: Array<unknown> = [];
  let policyWarmerCalls = 0;

  try {
    await expect(
      syncAfterDocumentNotFound(
        fixture,
        execSql,
        {
          code: DOCUMENT_NOT_FOUND_ERROR_CODE,
          endpoint: "submit",
          getDocumentPurgeProof: async (_documentId, options) => {
            proofRequests.push(options);
            return {
              ...purgeProof,
              authorizingContainerPath: substitutedContainerPath,
            };
          },
          message: "Document not found",
        },
        {
          onRemoteDocumentDeleted: ({ documentId }) => {
            deletedDocumentIds.push(documentId);
          },
          warmReferencedPrincipalPolicies: async () => {
            policyWarmerCalls += 1;
          },
        },
      ),
    ).rejects.toMatchObject({ name: "KeyingVerificationError" });
    expect(deletedDocumentIds).toEqual([]);
    expect(policyWarmerCalls).toBe(0);
    expect(proofRequests).toEqual([undefined]);
  } finally {
    close();
  }
});

// The destructive local teardown must never key off a bare HTTP 404:
// proxy/tunnel error pages, deploy-skew route misses, and container-level
// lookups all produce one without the document being deleted.
const failClosedNotFoundCases = [
  {
    name: "syncRemoteDocument fails closed on a bare 404 without the deletion code",
    database: "bare-404-sync",
    endpoint: "submit",
    message: "Document not found",
  },
  {
    name: "syncRemoteDocument fails closed on a 404 with an unknown code",
    code: "some_future_code",
    database: "unknown-code-404-sync",
    endpoint: "submit",
    message: "Not found",
  },
  {
    name: "syncRemoteDocument fails closed on a bare writer-projection 404",
    database: "bare-404-projection-sync",
    endpoint: "projection",
    message: "Document manifest head missing",
  },
] as const;

for (const { database, name, ...notFound } of failClosedNotFoundCases) {
  test(name, async () => {
    const fixture = await createMaterializedSyncFixture();
    const deletedDocumentIds: string[] = [];
    const reportedErrors: string[] = [];
    const { close, execSql } = await createTestExecSql(database);

    try {
      const synced = await syncAfterDocumentNotFound(
        fixture,
        execSql,
        {
          ...notFound,
          report: () => {
            reportedErrors.push(notFound.message);
          },
        },
        {
          onRemoteDocumentDeleted: ({ documentId }) => {
            deletedDocumentIds.push(documentId);
          },
        },
      );

      expect(synced).toBeNull();
      expect(deletedDocumentIds).toEqual([]);
      expect(reportedErrors).toEqual([notFound.message]);
    } finally {
      close();
    }
  });
}

test("syncRemoteDocument notifies when writer projection returns coded document 404", async () => {
  const fixture = await createMaterializedSyncFixture();
  const deletedDocumentIds: string[] = [];
  const reportedErrors: string[] = [];
  const message = "Document not found";
  const { close, execSql } = await createTestExecSql(
    "deleted-document-projection-sync",
  );
  try {
    const purgeProof = await createDocumentPurgeProof(
      fixture.author,
      fixture.writerProjection,
    );

    const synced = await syncAfterDocumentNotFound(
      fixture,
      execSql,
      {
        code: DOCUMENT_NOT_FOUND_ERROR_CODE,
        endpoint: "projection",
        getDocumentPurgeProof: async () => purgeProof,
        message,
        report: () => {
          reportedErrors.push(message);
        },
      },
      {
        onRemoteDocumentDeleted: ({ documentId }) => {
          deletedDocumentIds.push(documentId);
        },
      },
    );

    expect(synced).toBeNull();
    expect(deletedDocumentIds).toEqual([fixture.writerProjection.documentId]);
    expect(reportedErrors).toEqual([]);
  } finally {
    close();
  }
});
