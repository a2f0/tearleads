import { expect, test } from "bun:test";
import type { ApiClient } from "@tearleads/api-client";
import { createTestExecSql } from "@tearleads/test-utils";
import type { CreateOrganizationRequest } from "@tearleads/validators/request";
import type { CreateOrganizationResponse } from "@tearleads/validators/response";
import { eq } from "drizzle-orm";
import invariant from "invariant";
import {
  createSqlClient,
  noIdentityChange,
  setGeneratedIdentity,
} from "../../../test/helpers/data/clientTestSupport";
import { respondToOrganizationProvisioning } from "../../../test/helpers/data/organizationProvisioningResponder";
import {
  seededUserDeviceChainResult,
  seedTestUserDeviceEnrollment,
} from "../../../test/helpers/data/seedUserDeviceEnrollment";
import { clientSqlTables, containers } from "../../data/sqlite/schema";
import { organizationProvisioningAttempts } from "../../data/sqlite/schema/organizationProvisioningAttemptSchema";
import { getClientSQLitePersistenceRuntime } from "../../data/sqlite/sqlitePersistenceRuntime";
import type { ExecSql, ExecSqlClientLike } from "../../data/sqlite/sqlSchema";
import { ensureSqlTables } from "../../data/sqlite/sqlTableSchema";
import { createIdentity } from "../identity";
import { Database } from "../runtime/database";
import { createSession } from "./index";

class ResetFailingDatabase extends Database {
  private failNextReset = true;

  constructor(
    client: ExecSqlClientLike,
    private readonly resetExecSql: ExecSql,
  ) {
    super({ client });
  }

  override requireExecSql(operation?: string): ExecSql {
    if (operation !== "recoverPurgedOrganization") {
      return super.requireExecSql(operation);
    }
    return (async (sql, bind, options) => {
      if (this.failNextReset) {
        this.failNextReset = false;
        throw new Error("local reset interrupted");
      }
      return this.resetExecSql(sql, bind, options);
    }) as ExecSql;
  }
}

test("recovery reuses its durable replacement after a local reset failure", async () => {
  const { close, execSql } = await createTestExecSql(
    "session-purge-recovery-reset-retry-test",
  );
  const oldOrganizationId = crypto.randomUUID();
  const userId = crypto.randomUUID();
  const requests: CreateOrganizationRequest[] = [];
  let serverResponse: CreateOrganizationResponse | null = null;
  const api = {
    createOrganization: async (request: CreateOrganizationRequest) => {
      requests.push(request);
      serverResponse ??= await respondToOrganizationProvisioning(request);
      return serverResponse;
    },
    clearWriterProjectionCaches: () => undefined,
    getOrganizationBilling: async (organizationId: string) => {
      const active = organizationId !== oldOrganizationId;
      return {
        activeMemberCount: 1,
        assignedSeatCount: active ? 1 : 0,
        assignedUserIds: active ? [userId] : [],
        currentPeriodEndsAt: active ? "2099-01-01T00:00:00.000Z" : null,
        currentPeriodStartsAt: active ? "2026-08-29T00:00:00.000Z" : null,
        currentUserHasSyncSeat: active,
        disabledAt: null,
        organizationId,
        pendingSeatCount: null,
        provider: null,
        purgeAfter: null,
        canCancelDirectly: false,
        subscriptionSource: null,
        seatCount: active ? 1 : 0,
        status: active ? ("active" as const) : ("purged" as const),
        trialEndsAt: null,
      };
    },
    getUserDeviceChainResult: async (
      requestedUserId: string,
      afterVersion?: number,
    ) => seededUserDeviceChainResult(execSql, requestedUserId, afterVersion),
    getAuthToken: () => null,
    setAuthToken: () => undefined,
  } as unknown as ApiClient;
  const identity = createIdentity({}, noIdentityChange, () => undefined);
  const session = createSession({
    identityTrustDomain: "https://api.example.test",
    api,
    database: new ResetFailingDatabase(createSqlClient(execSql), execSql),
    identity,
    log: () => undefined,
    logError: () => undefined,
    onUserIdentityAvailable: async () => undefined,
  });

  try {
    await ensureSqlTables(execSql, clientSqlTables);
    await getClientSQLitePersistenceRuntime(execSql)
      .db.insert(containers)
      .values({
        id: "retry-retained-root",
        organizationId: oldOrganizationId,
        parentId: null,
        metadataDocumentId: "retry-old-metadata",
        systemSlot: "root",
        localCreatedAt: "2026-08-01T00:00:00.000Z",
        localUpdatedAt: "2026-08-01T00:00:00.000Z",
      });
    await setGeneratedIdentity(identity);
    if (!identity.signingKeyPair || !identity.encapsulationKeyPair) {
      throw new Error("expected generated identity");
    }
    await seedTestUserDeviceEnrollment(execSql, {
      encapsulationKeyPair: identity.encapsulationKeyPair,
      signingKeyPair: identity.signingKeyPair,
      userId,
    });
    session.setContext({
      defaultOrganizationId: oldOrganizationId,
      organizationId: oldOrganizationId,
      userId,
    });

    await expect(
      session.recoverPurgedOrganization(oldOrganizationId),
    ).rejects.toThrow("local reset interrupted");
    expect(requests).toHaveLength(1);
    expect(
      await getClientSQLitePersistenceRuntime(execSql)
        .db.select()
        .from(organizationProvisioningAttempts),
    ).toHaveLength(1);

    const recovered =
      await session.recoverPurgedOrganization(oldOrganizationId);
    invariant(recovered, "expected recovered organization");
    expect(requests).toHaveLength(3);
    const firstRequest = requests[0];
    invariant(firstRequest, "expected first replacement request");
    expect(requests[1]).toEqual(firstRequest);
    expect(requests[2]).toEqual({
      ...firstRequest,
      finalizeReplacement: true,
    });
    expect(recovered.organizationId).toBe(firstRequest.organizationId);
    expect(
      await getClientSQLitePersistenceRuntime(execSql)
        .db.select()
        .from(organizationProvisioningAttempts),
    ).toEqual([]);
    expect(
      await getClientSQLitePersistenceRuntime(execSql)
        .db.select()
        .from(containers)
        .where(eq(containers.id, "retry-retained-root")),
    ).toEqual([]);
    const [reboundRoot] = await getClientSQLitePersistenceRuntime(execSql)
      .db.select()
      .from(containers)
      .where(eq(containers.parentId, recovered.containerId));
    expect(reboundRoot?.organizationId).toBe(recovered.organizationId);
    expect(reboundRoot?.parentId).toBe(recovered.containerId);
    expect(reboundRoot?.id).not.toBe("retry-retained-root");
  } finally {
    close();
  }
});

test("recovery retries server finalization after the local reset commits", async () => {
  const { close, execSql } = await createTestExecSql(
    "session-purge-recovery-finalization-retry-test",
  );
  const oldOrganizationId = crypto.randomUUID();
  const userId = crypto.randomUUID();
  const requests: CreateOrganizationRequest[] = [];
  let serverResponse: CreateOrganizationResponse | null = null;
  let loseFinalizationResponse = true;
  const api = {
    createOrganization: async (request: CreateOrganizationRequest) => {
      requests.push(request);
      serverResponse ??= await respondToOrganizationProvisioning(request);
      if (request.finalizeReplacement && loseFinalizationResponse) {
        loseFinalizationResponse = false;
        throw new Error("finalization response lost after server commit");
      }
      return serverResponse;
    },
    clearWriterProjectionCaches: () => undefined,
    getOrganizationBilling: async (organizationId: string) => {
      const active = organizationId !== oldOrganizationId;
      return {
        activeMemberCount: 1,
        assignedSeatCount: active ? 1 : 0,
        assignedUserIds: active ? [userId] : [],
        currentPeriodEndsAt: active ? "2099-01-01T00:00:00.000Z" : null,
        currentPeriodStartsAt: active ? "2026-08-29T00:00:00.000Z" : null,
        currentUserHasSyncSeat: active,
        disabledAt: null,
        organizationId,
        pendingSeatCount: null,
        provider: null,
        purgeAfter: null,
        canCancelDirectly: false,
        subscriptionSource: null,
        seatCount: active ? 1 : 0,
        status: active ? ("active" as const) : ("purged" as const),
        trialEndsAt: null,
      };
    },
    getUserDeviceChainResult: async (
      requestedUserId: string,
      afterVersion?: number,
    ) => seededUserDeviceChainResult(execSql, requestedUserId, afterVersion),
    getAuthToken: () => null,
    setAuthToken: () => undefined,
  } as unknown as ApiClient;
  const identity = createIdentity({}, noIdentityChange, () => undefined);
  let remoteSyncResetCount = 0;
  const session = createSession({
    identityTrustDomain: "https://api.example.test",
    api,
    database: new Database({ client: createSqlClient(execSql) }),
    identity,
    log: () => undefined,
    logError: () => undefined,
    onRemoteSyncReset: () => {
      remoteSyncResetCount += 1;
    },
    onUserIdentityAvailable: async () => undefined,
  });

  try {
    await ensureSqlTables(execSql, clientSqlTables);
    await getClientSQLitePersistenceRuntime(execSql)
      .db.insert(containers)
      .values({
        id: "finalization-retry-root",
        organizationId: oldOrganizationId,
        parentId: null,
        metadataDocumentId: "finalization-retry-metadata",
        systemSlot: "root",
        localCreatedAt: "2026-08-01T00:00:00.000Z",
        localUpdatedAt: "2026-08-01T00:00:00.000Z",
      });
    await setGeneratedIdentity(identity);
    if (!identity.signingKeyPair || !identity.encapsulationKeyPair) {
      throw new Error("expected generated identity");
    }
    await seedTestUserDeviceEnrollment(execSql, {
      encapsulationKeyPair: identity.encapsulationKeyPair,
      signingKeyPair: identity.signingKeyPair,
      userId,
    });
    session.setContext({
      defaultOrganizationId: oldOrganizationId,
      organizationId: oldOrganizationId,
      userId,
    });

    await expect(
      session.recoverPurgedOrganization(oldOrganizationId),
    ).rejects.toThrow("finalization response lost after server commit");
    const replacement = serverResponse as CreateOrganizationResponse | null;
    invariant(replacement, "expected replacement response");
    expect(requests.map((request) => request.finalizeReplacement)).toEqual([
      undefined,
      true,
    ]);
    expect(session.organizationId).toBe(oldOrganizationId);
    // The local SQLite id remap already committed before finalization threw,
    // so cached stores must already have been rotated off the old ids.
    expect(remoteSyncResetCount).toBe(1);
    expect(
      await getClientSQLitePersistenceRuntime(execSql)
        .db.select()
        .from(containers)
        .where(eq(containers.id, "finalization-retry-root")),
    ).toEqual([]);
    const [reboundRoot] = await getClientSQLitePersistenceRuntime(execSql)
      .db.select()
      .from(containers)
      .where(eq(containers.parentId, replacement.rootContainerId));
    expect(reboundRoot?.organizationId).toBe(replacement.organizationId);
    expect(reboundRoot?.id).not.toBe("finalization-retry-root");
    expect(
      await getClientSQLitePersistenceRuntime(execSql)
        .db.select()
        .from(organizationProvisioningAttempts),
    ).toHaveLength(1);

    const recovered =
      await session.recoverPurgedOrganization(oldOrganizationId);
    invariant(recovered, "expected finalized replacement");
    expect(requests.map((request) => request.finalizeReplacement)).toEqual([
      undefined,
      true,
      undefined,
      true,
    ]);
    expect(recovered.organizationId).toBe(replacement.organizationId);
    expect(session.organizationId).toBe(replacement.organizationId);
    expect(
      await getClientSQLitePersistenceRuntime(execSql)
        .db.select()
        .from(organizationProvisioningAttempts),
    ).toEqual([]);
  } finally {
    close();
  }
});
