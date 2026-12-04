import type { ApiClient } from "@tearleads/api-client";
import type { SigningKeyPair } from "@tearleads/crypto";
import { createTestExecSql } from "@tearleads/test-utils";
import type { CreateOrganizationRequest } from "@tearleads/validators/request";
import type {
  CreateOrganizationResponse,
  OrganizationBillingResponse,
} from "@tearleads/validators/response";
import { createIdentity } from "../../../src/client/identity";
import { Database } from "../../../src/client/runtime/database";
import { createSession } from "../../../src/client/session";
import {
  clientSqlTables,
  containers,
  principalPolicyCheckpoints,
} from "../../../src/data/sqlite/schema";
import { accessManifestCheckpoints } from "../../../src/data/sqlite/schema/keyingCheckpointSchema";
import { getClientSQLitePersistenceRuntime } from "../../../src/data/sqlite/sqlitePersistenceRuntime";
import { ensureSqlTables } from "../../../src/data/sqlite/sqlTableSchema";
import {
  createSqlClient,
  noIdentityChange,
  setGeneratedIdentity,
} from "../data/clientTestSupport";
import { respondToOrganizationProvisioning } from "../data/organizationProvisioningResponder";
import {
  seededUserDeviceChainResult,
  seedTestUserDeviceEnrollment,
} from "../data/seedUserDeviceEnrollment";

function billing(
  organizationId: string,
  userId: string,
  active: boolean,
): OrganizationBillingResponse {
  return {
    organizationId,
    activeMemberCount: 1,
    assignedSeatCount: active ? 1 : 0,
    assignedUserIds: active ? [userId] : [],
    currentUserHasSyncSeat: active,
    currentPeriodEndsAt: active ? "2099-01-01T00:00:00.000Z" : null,
    currentPeriodStartsAt: active ? "2026-09-28T00:00:00.000Z" : null,
    disabledAt: null,
    pendingSeatCount: null,
    provider: null,
    purgeAfter: null,
    canCancelDirectly: false,
    subscriptionSource: null,
    seatCount: active ? 1 : 0,
    status: active ? "active" : "purged",
    trialEndsAt: null,
  };
}

export async function createOrganizationReplacementRecoveryHarness(
  respond: (input: {
    request: CreateOrganizationRequest;
    response: CreateOrganizationResponse;
    signingKeyPair: SigningKeyPair;
  }) => CreateOrganizationResponse | Promise<CreateOrganizationResponse>,
) {
  const { close, execSql } = await createTestExecSql("authenticated-recovery");
  const oldOrganizationId = crypto.randomUUID();
  const userId = crypto.randomUUID();
  const rootId = crypto.randomUUID();
  const identity = createIdentity({}, noIdentityChange, () => {});
  await setGeneratedIdentity(identity);
  const signingKeyPair = identity.snapshot.signingKeyPair;
  const encapsulationKeyPair = identity.snapshot.encapsulationKeyPair;
  if (!signingKeyPair || !encapsulationKeyPair) {
    throw new Error("Expected signing identity");
  }
  const deviceState = await seedTestUserDeviceEnrollment(execSql, {
    encapsulationKeyPair,
    signingKeyPair,
    userId,
  });
  const requests: CreateOrganizationRequest[] = [];
  let clearCount = 0;
  const api = {
    createOrganization: async (request: CreateOrganizationRequest) => {
      requests.push(request);
      return respond({
        request,
        response: await respondToOrganizationProvisioning(request),
        signingKeyPair: deviceState.device.signingKeyPair,
      });
    },
    clearWriterProjectionCaches: () => {
      clearCount++;
    },
    getOrganizationBilling: async (organizationId: string) =>
      billing(organizationId, userId, organizationId !== oldOrganizationId),
    getUserDeviceChainResult: async (
      requestedUserId: string,
      afterVersion?: number,
    ) => seededUserDeviceChainResult(execSql, requestedUserId, afterVersion),
    getAuthToken: () => null,
    setAuthToken: () => {},
  } as unknown as ApiClient;
  const session = createSession({
    identityTrustDomain: "https://api.example.test",
    api,
    database: new Database({ client: createSqlClient(execSql) }),
    identity,
    log: () => {},
    logError: () => {},
    onUserIdentityAvailable: async () => {},
  });
  await ensureSqlTables(execSql, clientSqlTables);
  const { db } = getClientSQLitePersistenceRuntime(execSql);
  const updatedAt = "2026-09-28T00:00:00.000Z";
  await db.insert(containers).values({
    id: rootId,
    organizationId: oldOrganizationId,
    parentId: null,
    metadataDocumentId: crypto.randomUUID(),
    systemSlot: "root",
    localCreatedAt: updatedAt,
    localUpdatedAt: updatedAt,
  });
  await db.insert(accessManifestCheckpoints).values({
    objectKind: "container",
    objectId: rootId,
    organizationId: oldOrganizationId,
    epoch: 2,
    manifestHash: "a".repeat(64),
    updatedAt,
  });
  await db.insert(principalPolicyCheckpoints).values({
    principalType: "organization",
    principalId: oldOrganizationId,
    organizationId: oldOrganizationId,
    version: 2,
    stateHash: "b".repeat(64),
    updatedAt,
  });
  session.setContext({
    organizationId: oldOrganizationId,
    defaultOrganizationId: oldOrganizationId,
    containerId: rootId,
    userId,
  });
  const protectedState = () =>
    Promise.all(
      [containers, accessManifestCheckpoints, principalPolicyCheckpoints].map(
        (table) => db.select().from(table),
      ),
    );
  return {
    close,
    execSql,
    db,
    identity,
    session,
    oldOrganizationId,
    userId,
    rootId,
    requests,
    protectedState,
    clearCount: () => clearCount,
  };
}
