import { expect, test } from "bun:test";
import { createDocument, encodeVersionVector } from "@tearleads/loro";
import { createTestExecSql } from "@tearleads/test-utils";
import { DocumentMoveIntentRepository } from "../../../data/persistence/container-contents/documentMoveIntentPersistence";
import { sqlDocumentsPersistence } from "../../../data/persistence/documents/documentsPersistence";
import { DocumentRecordRepository } from "../../../data/persistence/documents/records";
import type { ExecSql } from "../../../data/sqlite/sqlSchema";
import {
  ContainerSyncWatermarkRepository,
  createContainerParentSyncLane,
  defaultContainerContentsPersistence,
} from "../../../workflows/container-contents/containerPersistence";
import {
  saveTestDocument,
  saveTestSyncedContainer,
} from "../../../workflows/container-contents/documentQueries/documentQueries.testFixtures";
import {
  hydrateOfflineSessionRoles,
  persistVerifiedSessionRole,
} from "../../../workflows/container-contents/remoteHydration/destination/destinationRoleCache";
import {
  hasStartupContainerSyncWork,
  inspectStartupHydration,
} from "./startupHydration";

const TEST_ORGANIZATION_ID = "org-1";

async function createStartupWorkFixture(testDbName: string) {
  const { close, execSql } = await createTestExecSql(testDbName);
  await defaultContainerContentsPersistence.ensureSchema(execSql);
  await sqlDocumentsPersistence.ensureSchema(execSql);
  await new DocumentMoveIntentRepository(execSql).ensureSchema();
  const state = {
    containersById: new Map([["root-container", {}]]),
    persistence: defaultContainerContentsPersistence,
    runtime: { infra: { execSql } },
  };
  return { close, execSql, state };
}

async function saveSettledTestDocument(input: {
  execSql: Parameters<typeof sqlDocumentsPersistence.saveDocument>[0];
  id: string;
  seed: string;
}) {
  const settledDoc = await createDocument(input.seed);
  settledDoc.getText("text").update("settled");
  settledDoc.commit();
  const settledVersion = encodeVersionVector(settledDoc);
  await sqlDocumentsPersistence.saveDocument(
    input.execSql,
    {
      accessEpoch: 1,
      containerId: "root-container",
      documentId: `remote-${input.id}`,
      documentKind: "note",
      id: input.id,
      pendingBaseVersion: settledVersion,
      snapshotEndVersion: settledVersion,
      text: "settled",
      title: "Settled",
    },
    { updatedAt: "2026-07-20T00:00:00.000Z" },
  );
}

test("hasStartupContainerSyncWork is false when every document is settled", async () => {
  const { close, execSql, state } = await createStartupWorkFixture(
    "startup-work-settled",
  );
  try {
    await saveSettledTestDocument({ execSql, id: "settled-doc", seed: "s1" });
    await expect(hasStartupContainerSyncWork(state)).resolves.toBe(false);
  } finally {
    close();
  }
});

test("a metadata read owed before a restart is startup work even when nothing else is", async () => {
  const { close, execSql, state } = await createStartupWorkFixture(
    "startup-work-owed-metadata-read",
  );
  try {
    await expect(hasStartupContainerSyncWork(state)).resolves.toBe(false);
    await defaultContainerContentsPersistence.requestContainerMetadataRevalidation(
      execSql,
      { advertisedUpdateCount: 1, documentId: "metadata-root" },
    );
    await expect(hasStartupContainerSyncWork(state)).resolves.toBe(true);
  } finally {
    close();
  }
});

test("startup restores a fresh durable root-lane hydration marker", async () => {
  const { close, execSql } = await createTestExecSql(
    "startup-restores-root-lane-hydration",
  );
  try {
    await new ContainerSyncWatermarkRepository(execSql).markChecked(
      createContainerParentSyncLane(null),
    );
    const state = {
      containerParentIdsNeedingHydration: new Set<string | null>(),
      containersById: new Map([
        [
          "remote-root",
          {
            container: {
              metadataDocumentId: "remote-root-metadata",
              parentId: null,
            },
          },
        ],
      ]),
      rootLaneHydrated: false,
      runtime: {
        auth: {
          isAuthenticated: true,
          organizationId: TEST_ORGANIZATION_ID,
        },
        infra: { execSql },
        state: { containerId: "remote-root", online: true },
      },
    };

    const shouldScheduleStaleRootRecovery = await inspectStartupHydration({
      state,
    });

    expect(state.rootLaneHydrated).toBe(true);
    expect(state.containerParentIdsNeedingHydration.size).toBe(0);
    expect(shouldScheduleStaleRootRecovery).toBe(false);
  } finally {
    close();
  }
});

test("startup schedules stale-root recovery with no durable sync work", async () => {
  const { close, execSql } = await createTestExecSql(
    "startup-schedules-stale-root-recovery",
  );
  try {
    await new ContainerSyncWatermarkRepository(execSql).markChecked(
      createContainerParentSyncLane(null),
    );
    const state = {
      containerParentIdsNeedingHydration: new Set<string | null>(),
      containersById: new Map([
        [
          "remote-root",
          {
            container: {
              metadataDocumentId: "remote-root-metadata",
              parentId: null,
            },
          },
        ],
      ]),
      rootLaneHydrated: false,
      runtime: {
        auth: {
          isAuthenticated: true,
          organizationId: TEST_ORGANIZATION_ID,
        },
        infra: { execSql },
        state: { containerId: "deleted-local-root", online: true },
      },
    };

    const shouldScheduleStaleRootRecovery = await inspectStartupHydration({
      state,
    });

    expect(state.rootLaneHydrated).toBe(true);
    expect(state.containerParentIdsNeedingHydration.size).toBe(0);
    expect(shouldScheduleStaleRootRecovery).toBe(true);
  } finally {
    close();
  }
});

test("stale startup marker failures are not reported", async () => {
  let rejectRead: (error: Error) => void = () => {};
  let markReadStarted: () => void = () => {};
  const readStarted = new Promise<void>((resolve) => {
    markReadStarted = resolve;
  });
  const execSql = (() =>
    new Promise((_, reject) => {
      rejectRead = reject;
      markReadStarted();
    })) as ExecSql;
  const reportedErrors: unknown[][] = [];
  const originalConsoleError = console.error;
  console.error = (...args: unknown[]) => {
    reportedErrors.push(args);
  };
  let current = true;
  try {
    const hydration = inspectStartupHydration({
      isCurrent: () => current,
      state: {
        containerParentIdsNeedingHydration: new Set(),
        containersById: new Map(),
        rootLaneHydrated: false,
        runtime: {
          auth: { isAuthenticated: true },
          infra: { execSql },
          state: { containerId: null, online: true },
        },
      },
    });
    await readStarted;
    current = false;
    rejectRead(new Error("stale database handle"));

    await expect(hydration).resolves.toBe(false);
    expect(reportedErrors).toHaveLength(0);
  } finally {
    console.error = originalConsoleError;
  }
});

test("hasStartupContainerSyncWork detects a durable pending document create", async () => {
  const { close, execSql, state } = await createStartupWorkFixture(
    "startup-work-pending-create",
  );
  try {
    // A never-synced local document: no remote id, create not yet attempted.
    await saveTestDocument({
      containerId: "root-container",
      documentId: null,
      execSql,
      id: "local-only-doc",
      title: "Pending create",
      updatedAt: "2026-07-23T14:19:12.658Z",
    });
    await expect(hasStartupContainerSyncWork(state)).resolves.toBe(true);
  } finally {
    close();
  }
});

test("hasStartupContainerSyncWork detects durable pending document updates", async () => {
  const { close, execSql, state } = await createStartupWorkFixture(
    "startup-work-pending-updates",
  );
  try {
    await saveSettledTestDocument({ execSql, id: "updated-doc", seed: "s2" });
    await sqlDocumentsPersistence.enqueuePendingUpdate(execSql, {
      localId: "updated-doc",
      partialEndVersionVector: "{}",
      partialStartVersionVector: "{}",
      updateData: "queued-update",
    });
    await expect(hasStartupContainerSyncWork(state)).resolves.toBe(true);
  } finally {
    close();
  }
});

test("hasStartupContainerSyncWork detects a durable metadata pull continuation", async () => {
  const { close, execSql, state } = await createStartupWorkFixture(
    "startup-work-metadata-pull-continuation",
  );
  try {
    await saveTestSyncedContainer({
      execSql,
      id: "root-container",
      name: "/",
      organizationId: "organization-id",
      pullContinuation: {
        commitLsn: "0/2",
        commitLsnMode: "tracked",
        cursor: "metadata-page-2",
      },
      timestamp: "2026-08-24T00:00:00.000Z",
    });

    await expect(hasStartupContainerSyncWork(state)).resolves.toBe(true);
  } finally {
    close();
  }
});

// Edge-case row 13's durable retry path: a fully-settled hydrated document
// with a recorded sync failure (a refused revalidation leaves no queued
// work) must still count as startup work so priming re-opens its store and
// retries — and stop counting once the row clears on a clean pass.
test("hasStartupContainerSyncWork detects a recorded sync failure", async () => {
  const { close, execSql, state } = await createStartupWorkFixture(
    "startup-work-sync-failure",
  );
  const records = new DocumentRecordRepository(execSql);
  try {
    await saveSettledTestDocument({ execSql, id: "refused-doc", seed: "s9" });
    await expect(hasStartupContainerSyncWork(state)).resolves.toBe(false);

    await records.recordDocumentSyncFailure(
      { appKind: "documents", localId: "refused-doc" },
      {
        attemptedAt: "2026-07-27T00:00:00.000Z",
        message: "Remote revalidation failed: container unavailable (409)",
      },
    );
    await expect(hasStartupContainerSyncWork(state)).resolves.toBe(true);

    await records.clearDocumentSyncFailure({
      appKind: "documents",
      localId: "refused-doc",
    });
    await expect(hasStartupContainerSyncWork(state)).resolves.toBe(false);
  } finally {
    close();
  }
});

test("hasStartupContainerSyncWork detects a pending document move intent", async () => {
  const { close, execSql, state } = await createStartupWorkFixture(
    "startup-work-pending-move-intent",
  );
  try {
    await saveSettledTestDocument({ execSql, id: "moved-doc", seed: "s3" });
    await new DocumentMoveIntentRepository(execSql).enqueueMoveIntent({
      documentId: "remote-moved-doc",
      localId: "moved-doc",
      sourceContainerId: "root-container",
      targetContainerId: "target-container",
    });
    await expect(hasStartupContainerSyncWork(state)).resolves.toBe(true);
  } finally {
    close();
  }
});

test("startup queues root-lane hydration when a fresh check lacks a verified session root role", async () => {
  const { close, execSql } = await createTestExecSql(
    "startup-unverified-acknowledged-root",
  );
  try {
    await new ContainerSyncWatermarkRepository(execSql).markChecked(
      createContainerParentSyncLane(null),
    );
    const makeState = (containerId: string) => ({
      containerParentIdsNeedingHydration: new Set<string | null>(),
      containersById: new Map([
        [
          "remote-root",
          {
            container: {
              metadataDocumentId: "remote-root-metadata",
              organizationId: TEST_ORGANIZATION_ID,
              parentId: null,
              systemSlot: null,
            },
          },
        ],
      ]),
      rootLaneHydrated: false,
      runtime: {
        auth: {
          isAuthenticated: true,
          organizationId: TEST_ORGANIZATION_ID,
          rootContainerId: "remote-root",
          userId: "user-1",
        },
        infra: { execSql },
        state: { containerId, online: true },
      },
    });

    // Empty verified_session_roots (upgraded install) forces immediate online root verification.
    const unverifiedState = makeState("remote-root");
    await expect(
      inspectStartupHydration({ state: unverifiedState }),
    ).resolves.toBe(false);
    expect(unverifiedState.rootLaneHydrated).toBe(false);
    expect([...unverifiedState.containerParentIdsNeedingHydration]).toEqual([
      null,
    ]);

    // Once verified_session_roots holds the verified root, normal startup respects the fresh marker.
    await persistVerifiedSessionRole(
      execSql,
      { id: "remote-root", organizationId: TEST_ORGANIZATION_ID },
      {
        createSignerUserId: "user-1",
        metadataDocumentId: "remote-root-metadata",
        parentId: null,
        rootContainerId: "remote-root",
        rootCreateManifestHash: "remote-root-genesis",
        rootCreateSignerUserId: "user-1",
        rootMetadataDocumentId: "remote-root-metadata",
        systemSlot: null,
      },
    );
    await hydrateOfflineSessionRoles(execSql);
    const verifiedState = makeState("remote-root");
    await expect(
      inspectStartupHydration({ state: verifiedState }),
    ).resolves.toBe(false);
    expect(verifiedState.rootLaneHydrated).toBe(true);
    expect(verifiedState.containerParentIdsNeedingHydration.size).toBe(0);

    // When active containerId is stale (stale-root recovery needed), live verification is still queued.
    const staleRecoveryState = makeState("deleted-local-root");
    await expect(
      inspectStartupHydration({ state: staleRecoveryState }),
    ).resolves.toBe(false);
    expect(staleRecoveryState.rootLaneHydrated).toBe(false);
    expect([...staleRecoveryState.containerParentIdsNeedingHydration]).toEqual([
      null,
    ]);

    // An unverified remote system child under the session root also queues the
    // root's child lane even when its check marker is fresh.
    const trashSlot = `sys_v1_${"t".repeat(43)}`;
    await new ContainerSyncWatermarkRepository(execSql).markChecked(
      createContainerParentSyncLane("remote-root"),
    );
    const childNeedsVerifyState = makeState("remote-root");
    childNeedsVerifyState.containersById.set("remote-trash", {
      container: {
        metadataDocumentId: "remote-trash-metadata",
        organizationId: TEST_ORGANIZATION_ID,
        parentId: "remote-root",
        systemSlot: trashSlot,
      },
    } as unknown as NonNullable<
      ReturnType<typeof childNeedsVerifyState.containersById.get>
    >);
    await expect(
      inspectStartupHydration({ state: childNeedsVerifyState }),
    ).resolves.toBe(false);
    expect([
      ...childNeedsVerifyState.containerParentIdsNeedingHydration,
    ]).toEqual(["remote-root"]);
    await persistVerifiedSessionRole(
      execSql,
      { id: "remote-trash", organizationId: TEST_ORGANIZATION_ID },
      {
        createSignerUserId: "user-1",
        metadataDocumentId: "remote-trash-metadata",
        parentId: "remote-root",
        rootContainerId: "remote-root",
        rootCreateManifestHash: "remote-root-genesis",
        rootCreateSignerUserId: "user-1",
        rootMetadataDocumentId: "remote-root-metadata",
        systemSlot: trashSlot,
      },
    );
    const childVerifiedState = {
      ...childNeedsVerifyState,
      containerParentIdsNeedingHydration: new Set<string | null>(),
    };
    await expect(
      inspectStartupHydration({ state: childVerifiedState }),
    ).resolves.toBe(false);
    expect(childVerifiedState.containerParentIdsNeedingHydration.size).toBe(0);
  } finally {
    close();
  }
});
