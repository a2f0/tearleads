import { expect, test } from "bun:test";
import type { ApiClient } from "@tearleads/api-client";
import { createTestExecSql } from "@tearleads/test-utils";
import type { OrganizationBillingResponse } from "@tearleads/validators/response";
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
import { userDeviceEnrollments } from "../../data/sqlite/schema/userDeviceEnrollmentSchema";
import { getClientSQLitePersistenceRuntime } from "../../data/sqlite/sqlitePersistenceRuntime";
import { ensureSqlTables } from "../../data/sqlite/sqlTableSchema";
import type { ExecSql } from "../../sqlite";
import { createIdentity } from "../identity";
import { Database } from "../runtime/database";
import { createSession } from "./index";
import { PurgedOrganizationRecoveryBillingRequiredError } from "./sessionRecoveryErrors";

function billingSnapshot(
  organizationId: string,
  status: OrganizationBillingResponse["status"],
): OrganizationBillingResponse {
  const active = status === "active";
  return {
    activeMemberCount: 1,
    assignedSeatCount: active ? 1 : 0,
    assignedUserIds: active ? ["current-user"] : [],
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
    status,
    trialEndsAt: null,
  };
}

function createHarness(input: {
  execSql: ExecSql;
  databaseId: string;
  identity?: ReturnType<typeof createIdentity>;
  onCreateOrganization?: () => Promise<void>;
  onExec?: () => void;
  onOrganizationRequest?: (
    request: Parameters<ApiClient["createOrganization"]>[0],
  ) => void;
  organizationBillingStatus?: "deleting" | "purged";
  replacementBillingStatus?: () => "active" | "local";
}) {
  let replacementOrganizationId: string | null = null;
  const api = {
    createOrganization: async (
      request: Parameters<ApiClient["createOrganization"]>[0],
    ) => {
      input.onOrganizationRequest?.(request);
      const response = await respondToOrganizationProvisioning(request);
      replacementOrganizationId = response.organizationId;
      await input.onCreateOrganization?.();
      return response;
    },
    clearWriterProjectionCaches: () => undefined,
    getOrganizationBilling: async (organizationId: string) =>
      billingSnapshot(
        organizationId,
        organizationId === replacementOrganizationId
          ? (input.replacementBillingStatus?.() ?? "active")
          : (input.organizationBillingStatus ?? "purged"),
      ),
    getUserDeviceChainResult: async (
      requestedUserId: string,
      afterVersion?: number,
    ) =>
      seededUserDeviceChainResult(input.execSql, requestedUserId, afterVersion),
    getAuthToken: () => null,
    setAuthToken: () => undefined,
  } as unknown as ApiClient;
  const identity =
    input.identity ?? createIdentity({}, noIdentityChange, () => undefined);
  const session = createSession({
    identityTrustDomain: "https://api.example.test",
    api,
    database: new Database({
      client: createSqlClient(input.execSql, input.onExec),
      id: input.databaseId,
    }),
    identity,
    log: () => undefined,
    logError: () => undefined,
    onUserIdentityAvailable: async () => undefined,
  });
  return { identity, session };
}

async function enrollTestDevice(
  execSql: ExecSql,
  identity: ReturnType<typeof createIdentity>,
  userId: string,
): Promise<void> {
  const signingKeyPair = identity.signingKeyPair;
  const encapsulationKeyPair = identity.encapsulationKeyPair;
  if (!signingKeyPair || !encapsulationKeyPair) {
    throw new Error("expected generated identity keys");
  }
  await seedTestUserDeviceEnrollment(execSql, {
    encapsulationKeyPair,
    signingKeyPair,
    userId,
  });
}

test("createOrganization returns the provisioned organization", async () => {
  const { close, execSql } = await createTestExecSql(
    "session-create-organization-test",
  );
  const { identity, session } = createHarness({
    databaseId: "create-organization-test-db",
    execSql,
  });

  try {
    await setGeneratedIdentity(identity);
    const userId = crypto.randomUUID();
    session.setContext({ userId });
    await enrollTestDevice(execSql, identity, userId);

    const result = await session.createOrganization();
    if (!result) throw new Error("expected organization");
    expect(session.organizationId).toBeNull();
    const signingFingerprint = identity.signingFingerprint;
    const sessionUserId = session.userId;
    if (!signingFingerprint || !sessionUserId)
      throw new Error("expected session identity");
    expect(session.snapshot.rootAcknowledgments).toContainEqual({
      signingFingerprint,
      userId: sessionUserId,
      organizationId: result.organizationId,
      rootContainerId: result.containerId,
    });
    expect(result).toEqual({
      containerId: expect.any(String),
      organizationId: expect.any(String),
    });
  } finally {
    close();
  }
});

test("createOrganization discards the result after the identity changes", async () => {
  const { close, execSql } = await createTestExecSql(
    "session-create-organization-race-test",
  );
  let switched = false;
  let switchIdentity = async () => undefined;
  let persistenceWritesAfterSwitch = 0;
  const { identity, session } = createHarness({
    databaseId: "create-organization-race-test-db",
    execSql,
    onCreateOrganization: () => switchIdentity(),
    onExec: () => {
      if (switched) {
        persistenceWritesAfterSwitch += 1;
      }
    },
  });

  try {
    await setGeneratedIdentity(identity);
    const userId = crypto.randomUUID();
    session.setContext({ userId });
    await enrollTestDevice(execSql, identity, userId);
    // The identity is replaced while the provisioning request is in flight.
    // The organization was created under keys that no longer describe the
    // active identity, so the caller must not receive it — and the workflow
    // must not run local persistence, whose captured database client an
    // identity switch closes or renews. Mirrors the registerIdentity
    // transition test.
    switchIdentity = async () => {
      await setGeneratedIdentity(identity);
      switched = true;
    };

    await expect(session.createOrganization()).resolves.toBeNull();
    expect(persistenceWritesAfterSwitch).toBe(0);
  } finally {
    close();
  }
});

test("native restore replays its organization after a client reload", async () => {
  const { close, execSql } = await createTestExecSql(
    "session-native-restore-reload-test",
  );
  const requests: Array<Parameters<ApiClient["createOrganization"]>[0]> = [];
  const first = createHarness({
    databaseId: "native-restore-reload-db",
    execSql,
    onOrganizationRequest: (request) => requests.push(request),
  });
  try {
    await setGeneratedIdentity(first.identity);
    const userId = crypto.randomUUID();
    first.session.setContext({ userId });
    await enrollTestDevice(execSql, first.identity, userId);
    const beforeReload =
      await first.session.prepareNativeSubscriptionRestoreOrganization();
    invariant(beforeReload, "expected native restore organization");

    const reloaded = createHarness({
      databaseId: "native-restore-reload-db",
      execSql,
      identity: first.identity,
      onOrganizationRequest: (request) => requests.push(request),
    });
    reloaded.session.setContext({ userId });
    const afterReload =
      await reloaded.session.prepareNativeSubscriptionRestoreOrganization();

    expect(afterReload).toEqual(beforeReload);
    expect(requests).toHaveLength(2);
    expect(requests[0]?.nativeSubscriptionRestore).toBe(true);
    expect(requests[1]?.organizationId).toBe(requests[0]?.organizationId);
    expect(
      await reloaded.session.completeNativeSubscriptionRestoreOrganization(
        beforeReload.organizationId,
      ),
    ).toBe(true);
    const nextRestore =
      await reloaded.session.prepareNativeSubscriptionRestoreOrganization();
    expect(nextRestore?.organizationId).not.toBe(beforeReload.organizationId);
  } finally {
    close();
  }
});

test("recoverPurgedOrganization waits for purge and rebinds local data to a fresh organization", async () => {
  const { close, execSql } = await createTestExecSql(
    "session-recover-purged-organization-test",
  );
  const oldOrganizationId = crypto.randomUUID();
  let requestedReplacement: string | undefined;
  const { identity, session } = createHarness({
    databaseId: "recover-purged-organization-test-db",
    execSql,
    onOrganizationRequest: (request) => {
      requestedReplacement = request.replacesOrganizationId;
    },
    organizationBillingStatus: "purged",
  });
  try {
    await ensureSqlTables(execSql, clientSqlTables);
    await getClientSQLitePersistenceRuntime(execSql)
      .db.insert(containers)
      .values({
        id: "retained-old-root",
        organizationId: oldOrganizationId,
        parentId: null,
        metadataDocumentId: "old-metadata",
        systemSlot: "root",
        localCreatedAt: "2026-08-01T00:00:00.000Z",
        localUpdatedAt: "2026-08-01T00:00:00.000Z",
      });
    await setGeneratedIdentity(identity);
    const userId = crypto.randomUUID();
    session.setContext({
      defaultOrganizationId: oldOrganizationId,
      organizationId: oldOrganizationId,
      userId,
    });
    await enrollTestDevice(execSql, identity, userId);

    const recovered =
      await session.recoverPurgedOrganization(oldOrganizationId);
    invariant(recovered, "expected recovered organization");
    expect(requestedReplacement).toBe(oldOrganizationId);
    expect(recovered.organizationId).not.toBe(oldOrganizationId);
    expect(recovered.replacedOrganizationId).toBe(oldOrganizationId);
    expect(session.defaultOrganizationId).toBe(recovered.organizationId);
    expect(session.organizationId).toBe(recovered.organizationId);
    expect(session.containerId).toBe(recovered.containerId);
    expect(
      await getClientSQLitePersistenceRuntime(execSql)
        .db.select()
        .from(containers)
        .where(eq(containers.id, "retained-old-root")),
    ).toEqual([]);
    const [reboundRoot] = await getClientSQLitePersistenceRuntime(execSql)
      .db.select()
      .from(containers)
      .where(eq(containers.parentId, recovered.containerId));
    expect(reboundRoot).toEqual(
      expect.objectContaining({
        organizationId: recovered.organizationId,
        parentId: recovered.containerId,
        systemSlot: null,
      }),
    );
    expect(reboundRoot?.id).not.toBe("retained-old-root");
  } finally {
    close();
  }
});

test("recoverPurgedOrganization rejects recovery while deletion is still running", async () => {
  const { close, execSql } = await createTestExecSql(
    "session-recover-deleting-organization-test",
  );
  const { identity, session } = createHarness({
    databaseId: "recover-deleting-organization-test-db",
    execSql,
    organizationBillingStatus: "deleting",
  });
  try {
    await setGeneratedIdentity(identity);
    const userId = crypto.randomUUID();
    session.setContext({ userId });
    await enrollTestDevice(execSql, identity, userId);
    await expect(
      session.recoverPurgedOrganization(crypto.randomUUID()),
    ).rejects.toThrow("cannot be recovered before its purge finishes");
  } finally {
    close();
  }
});

test("recoverPurgedOrganization waits for replacement billing before local rebind", async () => {
  const { close, execSql } = await createTestExecSql(
    "session-recover-purged-billing-gate-test",
  );
  const oldOrganizationId = crypto.randomUUID();
  let replacementBillingStatus: "active" | "local" = "local";
  const organizationRequests: Array<
    Parameters<ApiClient["createOrganization"]>[0]
  > = [];
  const { identity, session } = createHarness({
    databaseId: "recover-purged-billing-gate-db",
    execSql,
    onOrganizationRequest: (request) => organizationRequests.push(request),
    replacementBillingStatus: () => replacementBillingStatus,
  });
  try {
    await ensureSqlTables(execSql, clientSqlTables);
    await getClientSQLitePersistenceRuntime(execSql)
      .db.insert(containers)
      .values({
        id: "billing-gated-retained-root",
        organizationId: oldOrganizationId,
        parentId: null,
        metadataDocumentId: "billing-gated-old-metadata",
        systemSlot: "root",
        localCreatedAt: "2026-08-01T00:00:00.000Z",
        localUpdatedAt: "2026-08-01T00:00:00.000Z",
      });
    await setGeneratedIdentity(identity);
    const userId = crypto.randomUUID();
    session.setContext({
      defaultOrganizationId: oldOrganizationId,
      organizationId: oldOrganizationId,
      userId,
    });
    await enrollTestDevice(execSql, identity, userId);

    let billingError: PurgedOrganizationRecoveryBillingRequiredError | null =
      null;
    try {
      await session.recoverPurgedOrganization(oldOrganizationId);
    } catch (error) {
      if (error instanceof PurgedOrganizationRecoveryBillingRequiredError) {
        billingError = error;
      } else {
        throw error;
      }
    }
    invariant(billingError, "expected replacement billing error");
    const firstOrganizationRequest = organizationRequests[0];
    invariant(firstOrganizationRequest, "expected replacement request");
    expect(billingError.billingStatus).toBe("local");
    expect(billingError.replacementContainerId).toBe(
      firstOrganizationRequest.rootContainerId,
    );
    expect(organizationRequests).toHaveLength(1);
    expect(organizationRequests[0]?.finalizeReplacement).toBeUndefined();
    expect(session.organizationId).toBe(oldOrganizationId);
    const [waitingRoot] = await getClientSQLitePersistenceRuntime(execSql)
      .db.select()
      .from(containers)
      .where(eq(containers.id, "billing-gated-retained-root"));
    expect(waitingRoot).toEqual(
      expect.objectContaining({
        organizationId: oldOrganizationId,
        parentId: null,
        systemSlot: "root",
      }),
    );
    replacementBillingStatus = "active";

    const recovered =
      await session.recoverPurgedOrganization(oldOrganizationId);
    invariant(recovered, "expected recovered organization");
    expect(recovered.organizationId).toBe(
      billingError.replacementOrganizationId,
    );
    expect(session.organizationId).toBe(recovered.organizationId);
    expect(organizationRequests).toHaveLength(3);
    expect(organizationRequests[2]?.finalizeReplacement).toBe(true);
  } finally {
    close();
  }
});

test("recoverPurgedOrganization fails closed before provisioning when enrollment is not enrolled", async () => {
  for (const status of ["pending", "removed"] as const) {
    const { close, execSql } = await createTestExecSql(
      `session-purge-recovery-non-enrolled-${status}`,
    );
    const oldOrganizationId = crypto.randomUUID();
    const userId = crypto.randomUUID();
    const organizationRequests: Array<
      Parameters<ApiClient["createOrganization"]>[0]
    > = [];
    const { identity, session } = createHarness({
      databaseId: `session-purge-recovery-non-enrolled-${status}`,
      execSql,
      onOrganizationRequest: (request) => organizationRequests.push(request),
    });
    try {
      await ensureSqlTables(execSql, clientSqlTables);
      await getClientSQLitePersistenceRuntime(execSql)
        .db.insert(containers)
        .values({
          id: "retained-root",
          organizationId: oldOrganizationId,
          parentId: null,
          metadataDocumentId: "old-meta",
          systemSlot: "root",
          localCreatedAt: "2026-08-01T00:00:00.000Z",
          localUpdatedAt: "2026-08-01T00:00:00.000Z",
        });
      await setGeneratedIdentity(identity);
      session.setContext({
        defaultOrganizationId: oldOrganizationId,
        organizationId: oldOrganizationId,
        userId,
      });
      await enrollTestDevice(execSql, identity, userId);
      await getClientSQLitePersistenceRuntime(execSql)
        .db.update(userDeviceEnrollments)
        .set({ status })
        .where(eq(userDeviceEnrollments.userId, userId))
        .run();

      await expect(
        session.recoverPurgedOrganization(oldOrganizationId),
      ).rejects.toThrow("enrolled user device encryption key");
      expect(organizationRequests).toEqual([]);
      expect(
        await getClientSQLitePersistenceRuntime(execSql)
          .db.select()
          .from(containers)
          .where(eq(containers.id, "retained-root")),
      ).toHaveLength(1);
    } finally {
      close();
    }
  }
});
