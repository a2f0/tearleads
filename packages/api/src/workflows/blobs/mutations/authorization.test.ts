import { expect, test } from "bun:test";
import { getDefaultApiDatabaseKind } from "@tearleads/api-shared/postgres";
import { BLOB_MUTATION_ERROR_CODES } from "@tearleads/validators/response";
import {
  captureSyncError,
  expectContainerShareLockBlocksUpdate,
  expectManifestHeadUpdateBlocksBehindLock,
  insertManifestHeads,
} from "../../../../test/helpers/blobWorkflows/lockRaceFixtures";
import {
  lockAccessManifestHeadsForShare,
  lockAccessManifestHeadsForUpdate,
} from "../../../access/read/accessManifestStore";
import {
  assertBlobTargetOrganizationMatches,
  assertRequestedBlobTargetHeadsAreKnown,
  createAttachmentAuthorizationLockPlan,
} from "./authorization";

test("attachment authorization locks every path and key-target head", () => {
  const documentId = crypto.randomUUID();
  const targetDocumentId = crypto.randomUUID();
  expect(
    createAttachmentAuthorizationLockPlan({
      authorizingContainerIds: ["ancestor", "linked-a"],
      containerKekTargetClosureIds: ["target-ancestor"],
      documentId,
      existingBlobTargets: [
        { containerId: "target", documentId: targetDocumentId },
        { containerId: "linked-a", documentId },
      ],
      linkedContainerIds: ["linked-b", "linked-a"],
    }),
  ).toEqual({
    containerIds: [
      "ancestor",
      "linked-a",
      "linked-b",
      "target",
      "target-ancestor",
    ],
    documentIds: [documentId, targetDocumentId].sort(),
  });
});

test("attachment locks reject client-selected target heads", () => {
  expect(() =>
    assertRequestedBlobTargetHeadsAreKnown({
      documentId: "document",
      linkedContainerIds: ["linked-container"],
      requestedTargets: [
        { containerId: "unrelated-container", documentId: "document" },
      ],
    }),
  ).toThrow(
    expect.objectContaining({
      code: BLOB_MUTATION_ERROR_CODES.attachmentAccessStateStale,
      message: "Blob content-key target heads are stale",
      status: 409,
    }),
  );
  const duplicateError = captureSyncError(() => {
    assertRequestedBlobTargetHeadsAreKnown({
      documentId: "document",
      linkedContainerIds: ["linked-container"],
      requestedTargets: [
        { containerId: "linked-container", documentId: "document" },
        { containerId: "linked-container", documentId: "document" },
      ],
    });
  });
  expect(duplicateError).toMatchObject({
    code: undefined,
    message: "Blob content-key target heads are stale",
    status: 409,
  });
});

test("attachment locks refuse another document even at a linked container", () => {
  const foreignDocumentError = captureSyncError(() => {
    assertRequestedBlobTargetHeadsAreKnown({
      documentId: "document",
      linkedContainerIds: ["linked-container"],
      requestedTargets: [
        { containerId: "linked-container", documentId: "other-document" },
      ],
    });
  });
  expect(foreignDocumentError).toMatchObject({
    code: undefined,
    message: "Blob content-key target heads are stale",
    status: 409,
  });
});

test("attachment locks hide cross-organization blob ids", () => {
  const checkOrg = (actualOrganizationId: string) =>
    assertBlobTargetOrganizationMatches({
      actualOrganizationId,
      expectedOrganizationId: "request-organization",
    });
  expect(() => checkOrg("other-organization")).toThrow("Blob not found");
  expect(() => checkOrg("request-organization")).not.toThrow();
});

async function seedTwoContainerHeads(): Promise<readonly [string, string]> {
  const firstId = crypto.randomUUID();
  const secondId = crypto.randomUUID();
  await insertManifestHeads(
    "container",
    [firstId, secondId],
    crypto.randomUUID(),
  );
  return [firstId, secondId];
}

test.skipIf(getDefaultApiDatabaseKind() !== "postgres")(
  "opposite manifest-head plans serialize without deadlocking",
  async () => {
    const [firstId, secondId] = await seedTwoContainerHeads();

    await expectManifestHeadUpdateBlocksBehindLock({
      acquireLock: (tx) =>
        lockAccessManifestHeadsForUpdate("container", [firstId, secondId], tx),
      contenderIds: [secondId, firstId],
      contenderKind: "container",
    });
  },
  30_000,
);

test.skipIf(getDefaultApiDatabaseKind() !== "postgres")(
  "attachment locks block rekey on a non-authorizing linked target",
  async () => {
    const [authorizingContainerId, linkedTargetId] =
      await seedTwoContainerHeads();
    const lockPlan = createAttachmentAuthorizationLockPlan({
      authorizingContainerIds: [authorizingContainerId],
      containerKekTargetClosureIds: [authorizingContainerId, linkedTargetId],
      documentId: crypto.randomUUID(),
      existingBlobTargets: [],
      linkedContainerIds: [authorizingContainerId, linkedTargetId],
    });

    await expectContainerShareLockBlocksUpdate(
      lockPlan.containerIds,
      linkedTargetId,
    );
  },
  30_000,
);

test.skipIf(getDefaultApiDatabaseKind() !== "postgres")(
  "attachment locks block relink of another blob target document",
  async () => {
    const authorizingContainerId = crypto.randomUUID();
    const targetContainerId = crypto.randomUUID();
    const documentId = crypto.randomUUID();
    const targetDocumentId = crypto.randomUUID();
    const organizationId = crypto.randomUUID();
    await insertManifestHeads(
      "container",
      [authorizingContainerId, targetContainerId],
      organizationId,
    );
    await insertManifestHeads(
      "document",
      [documentId, targetDocumentId],
      organizationId,
    );
    const lockPlan = createAttachmentAuthorizationLockPlan({
      authorizingContainerIds: [authorizingContainerId],
      containerKekTargetClosureIds: [authorizingContainerId, targetContainerId],
      documentId,
      existingBlobTargets: [
        { containerId: targetContainerId, documentId: targetDocumentId },
      ],
      linkedContainerIds: [authorizingContainerId],
    });

    await expectManifestHeadUpdateBlocksBehindLock({
      acquireLock: async (tx) => {
        await lockAccessManifestHeadsForShare(
          "container",
          lockPlan.containerIds,
          tx,
        );
        await lockAccessManifestHeadsForShare(
          "document",
          lockPlan.documentIds,
          tx,
        );
      },
      contenderIds: [targetDocumentId],
      contenderKind: "document",
    });
  },
  30_000,
);
