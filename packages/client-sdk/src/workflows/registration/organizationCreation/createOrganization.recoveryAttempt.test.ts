import { expect, test } from "bun:test";
import {
  generateKemSeedAndKeyPair,
  generateSigningSeedAndKeyPair,
} from "@tearleads/crypto";
import { createTestExecSql } from "@tearleads/test-utils";
import type { CreateOrganizationRequest } from "@tearleads/validators/request";
import { execSqlClientFromExecSql } from "../../../../test/helpers/data/execSqlClient";
import { respondToOrganizationProvisioning } from "../../../../test/helpers/data/organizationProvisioningResponder";
import { seededUserDeviceChainResult } from "../../../../test/helpers/data/seedUserDeviceEnrollment";
import { createEnrolledOrganization as createOrganization } from "../../../../test/helpers/workflows/createEnrolledOrganization";
import { sqlContainerContentsPersistence } from "../../../data/persistence/container-contents/containerContentsPersistence";
import { principalPolicyCheckpoints } from "../../../data/sqlite/schema";
import { accessManifestCheckpoints } from "../../../data/sqlite/schema/keyingCheckpointSchema";
import { getClientSQLitePersistenceRuntime } from "../../../data/sqlite/sqlitePersistenceRuntime";

function requireRequest(
  request: CreateOrganizationRequest | null,
): CreateOrganizationRequest {
  if (!request) throw new Error("Expected a provisioning request");
  return request;
}

test("replacement provisioning replays exact artifacts after a lost response", async () => {
  const { close, execSql } = await createTestExecSql(
    "organization-replacement-lost-response-test",
  );
  const dbClient = execSqlClientFromExecSql(execSql);
  const encapsulationKeyPair = generateKemSeedAndKeyPair();
  const signingKeyPair = generateSigningSeedAndKeyPair();
  const userId = crypto.randomUUID();
  const replacesOrganizationId = crypto.randomUUID();
  let firstRequest: CreateOrganizationRequest | null = null;
  let retriedRequest: CreateOrganizationRequest | null = null;

  try {
    await expect(
      createOrganization({
        identityTrustDomain: "https://api.example.test",
        apiClient: {
          createOrganization: async (request) => {
            firstRequest = request;
            await respondToOrganizationProvisioning(request);
            throw new Error("response lost after server commit");
          },
        },
        dbClient,
        encapsulationKeyPair,
        replacesOrganizationId,
        signingKeyPair,
        userId,
      }),
    ).rejects.toThrow("response lost after server commit");

    const response = await createOrganization({
      identityTrustDomain: "https://api.example.test",
      apiClient: {
        createOrganization: async (request) => {
          retriedRequest = request;
          return respondToOrganizationProvisioning(request);
        },
      },
      dbClient,
      encapsulationKeyPair,
      replacesOrganizationId,
      signingKeyPair,
      userId,
    });

    const durableRequest = requireRequest(firstRequest);
    expect(requireRequest(retriedRequest)).toEqual(durableRequest);
    expect(response).toEqual(
      expect.objectContaining({
        organizationId: durableRequest.organizationId,
        rootContainerId: durableRequest.rootContainerId,
      }),
    );
  } finally {
    close();
  }
});

test("two devices adopt the same winning replacement organization", async () => {
  const left = await createTestExecSql("organization-replacement-left-device");
  const right = await createTestExecSql(
    "organization-replacement-right-device",
  );
  const encapsulationKeyPair = generateKemSeedAndKeyPair();
  const signingKeyPair = generateSigningSeedAndKeyPair();
  const userId = crypto.randomUUID();
  const replacesOrganizationId = crypto.randomUUID();
  const requests: CreateOrganizationRequest[] = [];
  let winningResponse: Awaited<
    ReturnType<typeof respondToOrganizationProvisioning>
  > | null = null;
  const apiClient = {
    createOrganization: async (request: CreateOrganizationRequest) => {
      requests.push(request);
      winningResponse ??= await respondToOrganizationProvisioning(request);
      return winningResponse;
    },
    getUserDeviceChainResult: async (
      requestedUserId: string,
      afterVersion?: number,
    ) =>
      seededUserDeviceChainResult(left.execSql, requestedUserId, afterVersion),
  };

  try {
    const leftResponse = await createOrganization({
      identityTrustDomain: "https://api.example.test",
      apiClient,
      dbClient: execSqlClientFromExecSql(left.execSql),
      execSql: left.execSql,
      encapsulationKeyPair,
      replacesOrganizationId,
      signingKeyPair,
      userId,
    });
    const rightResponse = await createOrganization({
      identityTrustDomain: "https://api.example.test",
      apiClient,
      dbClient: execSqlClientFromExecSql(right.execSql),
      execSql: right.execSql,
      encapsulationKeyPair,
      replacesOrganizationId,
      signingKeyPair,
      userId,
    });

    expect(requests).toHaveLength(2);
    expect(requests[1]?.organizationId).not.toBe(requests[0]?.organizationId);
    expect(rightResponse).toEqual(leftResponse);
    const winnerRootId = leftResponse?.rootContainerId;
    const losingRootId = requests[1]?.rootContainerId;
    if (!winnerRootId || !losingRootId) {
      throw new Error("Expected both replacement candidates");
    }
    await expect(
      sqlContainerContentsPersistence.containerExists(
        left.execSql,
        winnerRootId,
      ),
    ).resolves.toBe(true);
    await expect(
      sqlContainerContentsPersistence.containerExists(
        right.execSql,
        losingRootId,
      ),
    ).resolves.toBe(false);
    const authorization = leftResponse?.replacementAuthorization;
    if (!authorization) throw new Error("Expected winning authorization");
    const { db } = getClientSQLitePersistenceRuntime(right.execSql);
    expect(await db.select().from(accessManifestCheckpoints)).toEqual([
      expect.objectContaining({
        organizationId: authorization.organizationId,
        objectId: authorization.rootContainerId,
        manifestHash: authorization.rootManifestHash,
        epoch: 1,
      }),
    ]);
    expect(await db.select().from(principalPolicyCheckpoints)).toHaveLength(3);
    expect(await db.select().from(principalPolicyCheckpoints)).toEqual(
      expect.arrayContaining(
        [
          authorization.organizationId,
          authorization.adminGroupId,
          authorization.memberGroupId,
        ].map((principalId) =>
          expect.objectContaining({
            principalId,
            organizationId: authorization.organizationId,
          }),
        ),
      ),
    );
  } finally {
    left.close();
    right.close();
  }
});
