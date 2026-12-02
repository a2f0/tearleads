import { expect, test } from "bun:test";
import { createMockApiClient, createTestExecSql } from "@tearleads/test-utils";
import {
  createAuthor,
  createMutationResponseFromRequest,
  createParentProjection,
  createParentProjectionUserKeyResolver,
} from "../../../../../test/helpers/data/containerFixtures";
import { createResponseFromRequest } from "../../../../../test/helpers/data/documentResponseFixtures";
import { createContainerMutationServiceFixture } from "../../../../../test/helpers/workflows/containerMutationServiceFixture";
import { KeyingCheckpointRepository } from "../../../../data/persistence/keyingCheckpoints/keyingCheckpointRepository";
import type { ExecSql } from "../../../../data/sqlite/sqlSchema";

test("container create planning rolls back checkpoints after generation expiry", async () => {
  const parent = await createParentProjection();
  const { author } = await createAuthor({
    organizationId: parent.projection.organizationId,
    userId: parent.userId,
  });
  const database = await createTestExecSql(
    "container-create-projection-generation",
  );
  let submitted = false;
  let transactionStarted = false;
  const guardedExecSql = (async (...args: Parameters<ExecSql>) => {
    const rows = await database.execSql(...args);
    if (args[0].trim().toUpperCase().startsWith("BEGIN")) {
      transactionStarted = true;
    }
    return rows;
  }) as ExecSql;

  try {
    const created = await createContainerMutationServiceFixture({
      api: createMockApiClient({
        createContainerWithMetadataDocumentResult: async () => {
          submitted = true;
          throw new Error("expired create must not submit");
        },
        getContainerWriterProjection: async () => parent.projection,
        getCurrentPrincipalPolicy: async () => null,
      }),
      execSql: guardedExecSql,
      encapsulationSecretKey: parent.secretKey,
      reportSecurityIncident: async () => undefined,
      resolveTrustedUserIdentity: createParentProjectionUserKeyResolver(parent),
    }).createRemoteContainer({
      author,
      containerId: "expired-container-create",
      parentContainerId: parent.projection.containerId,
      resolveProjectionUserKey: createParentProjectionUserKeyResolver(parent),
      stillCurrent: () => !transactionStarted,
    });

    expect(created).toBeNull();
    expect(transactionStarted).toBe(true);
    expect(submitted).toBe(false);
    await expect(
      new KeyingCheckpointRepository(
        database.execSql,
      ).loadAccessManifestCheckpoint(
        "container",
        parent.projection.organizationId,
        parent.projection.containerId,
      ),
    ).resolves.toBeNull();
  } finally {
    database.close();
  }
});

test("container create hides state when its generation expires after acknowledgement", async () => {
  const parent = await createParentProjection();
  const database = await createTestExecSql(
    "container-create-acknowledgement-generation",
  );
  let acknowledgementCommitted = false;
  let current = true;
  let submitted = false;
  const guardedExecSql = (async (...args: Parameters<ExecSql>) => {
    const rows = await database.execSql(...args);
    if (submitted && args[0].trim().toUpperCase() === "COMMIT") {
      acknowledgementCommitted = true;
      current = false;
    }
    return rows;
  }) as ExecSql;

  try {
    const created = await createContainerMutationServiceFixture({
      api: createMockApiClient({
        createContainerWithMetadataDocumentResult: async (request) => {
          submitted = true;
          return {
            ok: true as const,
            data: {
              container: await createMutationResponseFromRequest(
                request.container,
              ),
              metadataDocument: await createResponseFromRequest(
                request.metadataDocument,
              ),
            },
          };
        },
        getContainerWriterProjection: async () => parent.projection,
        getCurrentPrincipalPolicy: async () => null,
      }),
      execSql: guardedExecSql,
      encapsulationSecretKey: parent.secretKey,
      reportSecurityIncident: async () => undefined,
      resolveTrustedUserIdentity: createParentProjectionUserKeyResolver(parent),
    }).createRemoteContainer({
      author: parent.author,
      containerId: "expired-after-acknowledgement",
      parentContainerId: parent.projection.containerId,
      resolveProjectionUserKey: createParentProjectionUserKeyResolver(parent),
      stillCurrent: () => current,
    });

    expect(acknowledgementCommitted).toBe(true);
    expect(created).toBeNull();
    await expect(
      new KeyingCheckpointRepository(
        database.execSql,
      ).loadAccessManifestCheckpoint(
        "container",
        parent.projection.organizationId,
        "expired-after-acknowledgement",
      ),
    ).resolves.not.toBeNull();
  } finally {
    database.close();
  }
});
