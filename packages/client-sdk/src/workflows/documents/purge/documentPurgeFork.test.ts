import { expect, test } from "bun:test";
import { createTestExecSql } from "@tearleads/test-utils";
import { createPurgeChainFixture } from "../../../../test/helpers/workflows/documentPurgeChain";
import { createMaterializedSyncFixture } from "../../../../test/helpers/workflows/materializedSyncFixture";
import { verifyDocumentWriterProjection } from "../../../data/keyingProjectionVerification/document/documentProjectionVerification";
import { KeyingCheckpointRepository } from "../../../data/persistence/keyingCheckpoints/keyingCheckpointRepository";
import { openPrincipalPolicyBundleReader } from "../../../data/persistence/principalPolicy/principalPolicyBundleRepository";
import { runWithSecurityIncidentReporting } from "../../../data/shared/securityIncidents";
import { createVerifiedRemoteDocumentDeletionHandler } from ".";

test("complete purge history conflicting with a local pin records an incident without refetching", async () => {
  const fixture = await createPurgeChainFixture();
  const original = await createMaterializedSyncFixture({
    containerId: "original-container",
    documentId: fixture.proof.documentId,
    organizationId: fixture.author.organizationId,
    userId: "original-writer",
  });
  const resolveUserKey = Object.assign(
    async (userId: string) =>
      userId === original.author.signerUserId
        ? original.resolveProjectionUserKey(userId)
        : fixture.resolveProjectionUserKey(userId),
    {
      userDeviceChain: async (
        identity: Parameters<
          NonNullable<typeof original.resolveProjectionUserKey.userDeviceChain>
        >[0],
      ) =>
        identity.userId === original.author.signerUserId
          ? (original.resolveProjectionUserKey.userDeviceChain?.(identity) ??
            null)
          : (fixture.resolveProjectionUserKey.userDeviceChain?.(identity) ??
            null),
    },
  );
  const database = await createTestExecSql(
    "purge-conflicting-complete-history",
  );
  const requestedFloors: (string | undefined)[] = [];
  const incidents: unknown[] = [];
  let deletions = 0;
  try {
    await verifyDocumentWriterProjection({
      execSql: database.execSql,
      openPrincipalPolicyBundleReader,
      projection: original.writerProjection,
      resolveUserKey,
    });
    const handler = createVerifiedRemoteDocumentDeletionHandler({
      apiClient: {
        getDocumentPurgeProof: async (_id, options) => {
          requestedFloors.push(options?.documentCheckpointManifestHash);
          // The API rejects a floor that is absent from its retained chain;
          // ApiClient maps that HTTP failure to null.
          return options ? null : fixture.proof;
        },
      },
      execSql: database.execSql,
      expectedOrganizationId: fixture.author.organizationId,
      resolveProjectionUserKey: resolveUserKey,
      onVerifiedDeletion: () => {
        deletions += 1;
      },
    });
    await expect(
      runWithSecurityIncidentReporting(
        async (error) => {
          incidents.push(error);
        },
        {
          operation: "document.purge",
          objectKind: "document",
          objectId: fixture.proof.documentId,
        },
        () => handler({ documentId: fixture.proof.documentId }),
      ),
    ).rejects.toMatchObject({ code: "stale_predecessor" });
    expect(requestedFloors).toEqual([undefined]);
    expect(incidents).toMatchObject([{ code: "stale_predecessor" }]);
    expect(deletions).toBe(0);
    expect(
      await new KeyingCheckpointRepository(
        database.execSql,
      ).loadAccessManifestCheckpoint(
        "document",
        fixture.author.organizationId,
        fixture.proof.documentId,
      ),
    ).toMatchObject({
      manifestHash: original.writerProjection.documentManifest.manifestHash,
      epoch: 1,
    });
  } finally {
    database.close();
  }
});
