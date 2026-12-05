import { expect, test } from "bun:test";
import { createDocument } from "@tearleads/loro";
import { createTestExecSql } from "@tearleads/test-utils";
import { CREATE_INTENT_HOLD_KINDS } from "../../../data/containers/shared/createIntentHoldMachine";
import { LocalSyncNoticeRepository } from "../../../data/persistence/container-contents/localSyncNoticePersistence";
import { createDomainScope } from "../../../data/shared/domainScope";
import { abandonStructuralRefusalMove } from "../../../workflows/container-contents/container-state/move/moveIntentRefusal";
import { defaultContainerContentsPersistence } from "../../../workflows/container-contents/containerPersistence";
import { createContainerContentsStoreState } from "../state";
import type { ContainerContentsStoreRuntime } from "../syncAgent/syncAgentTypes";
import { createContainerRecoveryMethods } from "./recoveryOperations";

const T0 = "2026-12-05T00:00:00.000Z";

function createTestRuntime(
  execSql: Awaited<ReturnType<typeof createTestExecSql>>["execSql"],
): ContainerContentsStoreRuntime {
  return {
    apiClient: {} as never,
    auth: { isAuthenticated: false, organizationId: "org-1", userId: "user-1" },
    crypto: {
      encapsulationKeyPair: null,
      signingKeyPair: null,
      userEncryptionSecretKeys: [],
    },
    infra: {
      dbStatus: "ready",
      execSql,
    },
    principalPolicies: {
      createWarmer: () => async () => undefined,
    },
    resolveTrustedUserIdentity: async () => null,
    state: {
      domainScope: createDomainScope(),
      events: [],
      online: false,
      organizationId: "org-1",
    },
    util: {
      isRemoteSyncBlocked: () => false,
      log: () => undefined,
      logError: () => undefined,
      reportSecurityIncident: async () => undefined,
    },
  } as unknown as ContainerContentsStoreRuntime;
}

test("cancelContainerMove, discardBlockedContainerCreate, and abandonStructuralRefusalMove maintain state and notices", async () => {
  const { close, execSql } = await createTestExecSql(
    "container-recovery-operations",
  );
  try {
    await defaultContainerContentsPersistence.ensureSchema(execSql);
    const runtime = createTestRuntime(execSql);
    const state = createContainerContentsStoreState(
      runtime,
      defaultContainerContentsPersistence,
    );
    state.snapshot = { ...state.snapshot, ready: true };
    const methods = createContainerRecoveryMethods(state);

    // 1. Seed a folder with a queued container.move intent and cancel it.
    await defaultContainerContentsPersistence.saveContainer(
      execSql,
      {
        effectiveAccessLevel: "admin",
        icon: null,
        id: "folder-a",
        metadataDocumentId: null,
        name: "Folder A",
        organizationId: "org-1",
        parentId: "folder-target",
      },
      null,
      {
        localUpdatedAt: T0,
        moveIntent: {
          parentContainerId: "folder-target",
          previousParentContainerId: "folder-orig",
        },
      },
    );
    const docA = await createDocument("folder-a");
    state.containersById.set("folder-a", {
      container: {
        effectiveAccessLevel: "admin",
        icon: null,
        id: "folder-a",
        localUpdatedAt: T0,
        metadataDocumentId: null,
        name: "Folder A",
        organizationId: "org-1",
        parentId: "folder-target",
        systemSlot: null,
      },
      doc: docA,
      record: {
        accessEpoch: 1,
        documentId: null,
        id: "folder-a",
        metadataUpdates: "",
        snapshotEndVersion: "",
      },
    } as never);

    // Healthy pending move cannot be cancelled while potentially in flight.
    expect(await methods.cancelContainerMove("folder-a")).toBe(false);
    // Once blocked or refused, cancelContainerMove reverts parentId and clears the intent.
    await execSql(
      `UPDATE local_intents SET sync_status = 'blocked', failure_code = 'move_access_denied', last_error = 'Forbidden' WHERE subject_id = 'folder-a'`,
    );
    expect(await methods.cancelContainerMove("folder-a")).toBe(true);
    expect(state.containersById.get("folder-a")?.container.parentId).toBe(
      "folder-orig",
    );
    expect(
      await defaultContainerContentsPersistence.listUnsyncedMoveIntents(
        execSql,
      ),
    ).toEqual([]);

    // 2. Seed a blocked local container create and discard it.
    await defaultContainerContentsPersistence.saveContainer(
      execSql,
      {
        effectiveAccessLevel: "admin",
        icon: null,
        id: "folder-blocked",
        metadataDocumentId: null,
        name: "Blocked Folder",
        organizationId: "org-1",
        parentId: "folder-orig",
      },
      null,
      {
        createIntent: { parentContainerId: "folder-orig" },
        localUpdatedAt: T0,
      },
    );
    await execSql(
      `UPDATE local_intents SET hold_kind = ? WHERE subject_id = 'folder-blocked'`,
      [CREATE_INTENT_HOLD_KINDS.pathTooDeep],
    );
    const docBlocked = await createDocument("folder-blocked");
    state.containersById.set("folder-blocked", {
      container: {
        effectiveAccessLevel: "admin",
        icon: null,
        id: "folder-blocked",
        localUpdatedAt: T0,
        metadataDocumentId: null,
        name: "Blocked Folder",
        organizationId: "org-1",
        parentId: "folder-orig",
        systemSlot: null,
      },
      doc: docBlocked,
      record: {
        accessEpoch: 1,
        documentId: null,
        id: "folder-blocked",
        metadataUpdates: "",
        snapshotEndVersion: "",
      },
    } as never);

    expect(await methods.discardBlockedContainerCreate("folder-blocked")).toBe(
      true,
    );
    expect(state.containersById.has("folder-blocked")).toBe(false);
    expect(
      await defaultContainerContentsPersistence.containerExists(
        execSql,
        "folder-blocked",
      ),
    ).toBe(false);

    // 3. abandonStructuralRefusalMove reverts parent and records a durable local_sync_notice.
    await defaultContainerContentsPersistence.saveContainer(
      execSql,
      {
        effectiveAccessLevel: "admin",
        icon: null,
        id: "folder-a",
        metadataDocumentId: null,
        name: "Folder A",
        organizationId: "org-1",
        parentId: "folder-deep",
      },
      null,
      {
        localUpdatedAt: T0,
        moveIntent: {
          parentContainerId: "folder-deep",
          previousParentContainerId: "folder-orig",
        },
      },
    );
    const [queuedIntent] =
      await defaultContainerContentsPersistence.listUnsyncedMoveIntents(
        execSql,
      );
    if (!queuedIntent) throw new Error("Expected queued move intent");
    let snapshotUpdated = false;
    const outcome = await abandonStructuralRefusalMove(
      {
        acceptedMoveRetry: {
          arm: () => undefined,
          resume: () => undefined,
        },
        host: {
          persistContainerState: async () => ({ status: "missing" }),
          updateSnapshot: () => {
            snapshotUpdated = true;
          },
        },
        intent: queuedIntent,
        isCreatePending: () => false,
        isCurrent: () => true,
        isRemoteSyncBlocked: () => false,
        requestRemoteReconciliation: () => undefined,
        state: {
          containersById: state.containersById,
          persistence: defaultContainerContentsPersistence,
          resolveProjectionUserKey: async () => null,
          runtime: state.runtime,
        },
      },
      "its path exceeded the maximum folder depth",
      "path_too_deep",
    );
    expect(outcome).toBe("failed");
    expect(snapshotUpdated).toBe(true);
    expect(state.containersById.get("folder-a")?.container.parentId).toBe(
      "folder-orig",
    );
    expect(
      await defaultContainerContentsPersistence.listUnsyncedMoveIntents(
        execSql,
      ),
    ).toEqual([]);
    const notices = await new LocalSyncNoticeRepository(execSql).listNotices({
      currentOrganizationId: "org-1",
    });
    expect(notices).toHaveLength(1);
    expect(notices[0]).toMatchObject({
      kind: "container_move_reverted",
      objectId: "folder-a",
      organizationId: "org-1",
      refusalCode: "path_too_deep",
    });
  } finally {
    close();
  }
});
