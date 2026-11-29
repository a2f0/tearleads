import { expect, test } from "bun:test";
import { createTestExecSql } from "@tearleads/test-utils";
import { createContainerContentsTestRuntime } from "../../../../test/helpers/workflows/containerContentsTestRuntime";
import { createDomainScope } from "../../../data/shared/domainScope";
import { createTestContainerState } from "../../../workflows/container-contents/container-state/containerState.testFixtures";
import { defaultContainerContentsPersistence } from "../../../workflows/container-contents/containerPersistence";
import { rememberDestinationRole } from "../../../workflows/container-contents/remoteHydration/destination/destinationRoleCache";
import { createContainerContentsStoreState } from "../state";
import type { ContainerContentsStoreSyncAgent } from "../syncAgent";
import { finalizeCreatedSystemContainer } from "./systemContainerPostCreate";

const ORG_ID = "org-1";
const ROOT_ID = "remote-root";
const SLOT = `sys_v1_${"s".repeat(43)}`;

test("finalizeCreatedSystemContainer retargets persisted createIntent in SQLite with awaitingParentListing hold when uncached twin exists", async () => {
  const db = await createTestExecSql("post-create-rebase-hold");
  try {
    await defaultContainerContentsPersistence.ensureSchema(db.execSql);
    const incidents: unknown[] = [];
    const baseRuntime = createContainerContentsTestRuntime({
      containerId: "local-root",
      domainScope: createDomainScope(),
      execSql: db.execSql,
      organizationId: ORG_ID,
      rootContainerId: ROOT_ID,
      userId: "victim-user",
    });
    const runtime = {
      ...baseRuntime,
      util: {
        ...baseRuntime.util,
        reportSecurityIncident: async (error: unknown) => {
          incidents.push(error);
        },
      },
    };
    const state = createContainerContentsStoreState(
      runtime,
      defaultContainerContentsPersistence,
    );
    const remoteRoot = createTestContainerState({
      id: ROOT_ID,
      organizationId: ORG_ID,
      parentId: null,
    });
    const remoteTwin = createTestContainerState({
      id: "remote-twin",
      organizationId: ORG_ID,
      parentId: ROOT_ID,
    });
    remoteTwin.container.systemSlot = SLOT;
    rememberDestinationRole(db.execSql, remoteRoot.container, {
      createSignerUserId: "victim-user",
      metadataDocumentId: `${ROOT_ID}-metadata`,
      parentId: null,
      rootContainerId: ROOT_ID,
      rootCreateManifestHash: "root-genesis",
      rootCreateSignerUserId: "victim-user",
      rootMetadataDocumentId: `${ROOT_ID}-metadata`,
      systemSlot: null,
    });
    state.containersById.set(ROOT_ID, remoteRoot);
    state.containersById.set(remoteTwin.container.id, remoteTwin);

    const localCandidate = createTestContainerState({
      id: "local-preauth-system",
      organizationId: "",
      parentId: "local-root",
      synced: false,
    });
    localCandidate.container.systemSlot = SLOT;
    await defaultContainerContentsPersistence.saveContainer(
      db.execSql,
      localCandidate.container,
      localCandidate.record,
      { createIntent: { parentContainerId: "local-root" } },
    );

    const syncAgent = {
      scheduleRemoteHydration: () => undefined,
      scheduleSync: () => undefined,
    } as unknown as ContainerContentsStoreSyncAgent;

    await finalizeCreatedSystemContainer({
      created: {
        containerState: localCandidate,
        initialUpdate: new Uint8Array(),
        shouldRequestSync: true,
      },
      logLabel: "test",
      state,
      syncAgent,
      systemSlot: SLOT,
    });

    const intentsAfterUncached =
      await defaultContainerContentsPersistence.listPendingCreateIntents(
        db.execSql,
      );
    expect(intentsAfterUncached).toHaveLength(1);
    expect(intentsAfterUncached[0]?.parentContainerId).toBe(ROOT_ID);
    expect(intentsAfterUncached[0]?.hold).toEqual({
      since: expect.any(String),
      status: "awaitingParentListing",
    });
    expect(incidents).toEqual([]);

    // Against a rejected foreign twin, the intent is retargeted to ROOT_ID
    // without an awaitingParentListing hold and reports signer_mismatch once.
    rememberDestinationRole(db.execSql, remoteTwin.container, {
      createSignerUserId: "attacker-user",
      metadataDocumentId: "remote-twin-metadata",
      parentId: ROOT_ID,
      rootContainerId: ROOT_ID,
      rootCreateManifestHash: "root-genesis",
      rootCreateSignerUserId: "victim-user",
      rootMetadataDocumentId: `${ROOT_ID}-metadata`,
      systemSlot: SLOT,
    });
    const secondLocal = createTestContainerState({
      id: "local-preauth-system-rejected",
      organizationId: "",
      parentId: "local-root",
      synced: false,
    });
    secondLocal.container.systemSlot = SLOT;
    await defaultContainerContentsPersistence.saveContainer(
      db.execSql,
      secondLocal.container,
      secondLocal.record,
      { createIntent: { parentContainerId: "local-root" } },
    );
    await finalizeCreatedSystemContainer({
      created: {
        containerState: secondLocal,
        initialUpdate: new Uint8Array(),
        shouldRequestSync: true,
      },
      logLabel: "test",
      state,
      syncAgent,
      systemSlot: SLOT,
    });

    const intentsAfterReject =
      await defaultContainerContentsPersistence.listPendingCreateIntents(
        db.execSql,
      );
    const rejectedIntent = intentsAfterReject.find(
      (row) => row.containerId === "local-preauth-system-rejected",
    );
    expect(rejectedIntent?.parentContainerId).toBe(ROOT_ID);
    expect(rejectedIntent?.hold).toEqual({ status: "none" });
    expect(incidents).toEqual([
      expect.objectContaining({ code: "signer_mismatch" }),
    ]);
  } finally {
    db.close();
  }
});
