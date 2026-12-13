import { expect, test } from "bun:test";
import { createTestExecSql } from "@tearleads/test-utils";
import type { ContainerSystemSlot } from "@tearleads/validators/containerSystemSlot";
import { createContainerContentsTestRuntime } from "../../../../test/helpers/workflows/containerContentsTestRuntime";
import { createDomainScope } from "../../../data/shared/domainScope";
import { createTestContainerState } from "../../../workflows/container-contents/container-state/containerState.testFixtures";
import { defaultContainerContentsPersistence } from "../../../workflows/container-contents/containerPersistence";
import { rememberDestinationRole } from "../../../workflows/container-contents/remoteHydration/destination/destinationRoleCache";
import { createContainerContentsStoreState } from "../state";
import type {
  ContainerContentsStoreSyncAgent,
  ContainerState,
} from "../syncAgent";
import { reslotLocalSystemContainer } from "./systemContainerReslot";

const EARLIER_SLOT =
  "sys_v1_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" as ContainerSystemSlot;
const CURRENT_SLOT =
  "sys_v1_ccccccccccccccccccccccccccccccccccccccccccc" as ContainerSystemSlot;
const ROOT_ID = "remote-root";
const ORG_ID = "organization";
const USER_ID = "user-1";

/**
 * A signed-in device that holds a never-uploaded copy on the earlier slot
 * beside the account's container on the current one. `creator` is who the
 * device has verified created the account's container, if anyone.
 */
async function withCopyBesideAccountContainer(
  creator: string | null,
  body: (fixture: {
    /** Runs while the move checks for a queued create, as a listing can. */
    readonly duringQueuedCreateCheck: (
      change: (local: ContainerState) => void,
    ) => void;
    readonly move: () => ReturnType<typeof reslotLocalSystemContainer>;
    readonly scheduled: () => number;
    readonly slotsById: () => Record<string, string | null>;
    readonly storedIds: () => Promise<string[]>;
  }) => Promise<void>,
): Promise<void> {
  const { close, execSql } = await createTestExecSql("system-reslot-fold");
  try {
    await defaultContainerContentsPersistence.ensureSchema(execSql);
    const runtime = createContainerContentsTestRuntime({
      containerId: ROOT_ID,
      domainScope: createDomainScope(),
      execSql,
      organizationId: ORG_ID,
      rootContainerId: ROOT_ID,
      userId: USER_ID,
    });
    let duringCheck: (() => void) | null = null;
    const state = createContainerContentsStoreState(runtime, {
      ...defaultContainerContentsPersistence,
      listPendingCreateIntents: async (...args) => {
        const intents =
          await defaultContainerContentsPersistence.listPendingCreateIntents(
            ...args,
          );
        duringCheck?.();
        return intents;
      },
    });
    state.snapshot = { nodes: [], ready: true };
    const root = createTestContainerState({
      id: ROOT_ID,
      organizationId: ORG_ID,
      parentId: null,
    });
    const account = createTestContainerState({
      id: "account-contacts",
      organizationId: ORG_ID,
      parentId: ROOT_ID,
    });
    account.container.systemSlot = CURRENT_SLOT;
    const local = createTestContainerState({
      id: "local-contacts",
      organizationId: ORG_ID,
      parentId: ROOT_ID,
      synced: false,
    });
    local.container.systemSlot = EARLIER_SLOT;
    for (const entry of [root, account, local]) {
      state.containersById.set(entry.container.id, entry);
      await defaultContainerContentsPersistence.saveContainer(
        execSql,
        entry.container,
        entry.record,
      );
    }
    if (creator) {
      rememberDestinationRole(execSql, account.container, {
        createSignerUserId: creator,
        metadataDocumentId: account.record.documentId ?? "",
        parentId: ROOT_ID,
        rootContainerId: ROOT_ID,
        rootCreateManifestHash: "root-genesis",
        rootCreateSignerUserId: USER_ID,
        rootMetadataDocumentId: root.record.documentId ?? "",
        systemSlot: CURRENT_SLOT,
      });
    }
    let scheduled = 0;
    const syncAgent = {
      scheduleSync: () => {
        scheduled += 1;
      },
    } as unknown as ContainerContentsStoreSyncAgent;
    await body({
      duringQueuedCreateCheck: (change) => {
        duringCheck = () => change(local);
      },
      move: () =>
        reslotLocalSystemContainer(
          state,
          syncAgent,
          local.container.id,
          CURRENT_SLOT,
        ),
      scheduled: () => scheduled,
      slotsById: () =>
        Object.fromEntries(
          Array.from(state.containersById.values(), (entry) => [
            entry.container.id,
            entry.container.systemSlot ?? null,
          ]),
        ),
      storedIds: async () =>
        (await defaultContainerContentsPersistence.loadContainers(execSql))
          .map(({ container }) => container.id)
          .sort(),
    });
  } finally {
    await close();
  }
}

test("a copy moved onto the slot the account's container holds folds into it", async () => {
  await withCopyBesideAccountContainer(USER_ID, async (fixture) => {
    const moved = await fixture.move();

    expect(moved).toMatchObject({
      id: "account-contacts",
      systemSlot: CURRENT_SLOT,
    });
    expect(fixture.slotsById()).toEqual({
      "account-contacts": CURRENT_SLOT,
      [ROOT_ID]: null,
    });
    expect(await fixture.storedIds()).toEqual(["account-contacts", ROOT_ID]);
    // What the copy held is now the account container's to upload.
    expect(fixture.scheduled()).toBe(1);
  });
});

test("a copy stays on its slot while the account's container is not verified as the user's own", async () => {
  for (const creator of [null, "another-user"]) {
    await withCopyBesideAccountContainer(creator, async (fixture) => {
      expect(await fixture.move()).toBeNull();
      expect(fixture.slotsById()).toEqual({
        "account-contacts": CURRENT_SLOT,
        "local-contacts": EARLIER_SLOT,
        [ROOT_ID]: null,
      });
      expect(await fixture.storedIds()).toEqual([
        "account-contacts",
        "local-contacts",
        ROOT_ID,
      ]);
      expect(fixture.scheduled()).toBe(0);
    });
  }
});

test("a copy a listing made remote during the move's check keeps its slot", async () => {
  // A listing updates the copy's state in place: the same object now
  // describes a container the server holds on its slot.
  await withCopyBesideAccountContainer(USER_ID, async (fixture) => {
    fixture.duringQueuedCreateCheck((local) => {
      local.record = { ...local.record, documentId: "metadata-from-listing" };
    });

    expect(await fixture.move()).toBeNull();
    expect(fixture.slotsById()["local-contacts"]).toBe(EARLIER_SLOT);
    expect(await fixture.storedIds()).toEqual([
      "account-contacts",
      "local-contacts",
      ROOT_ID,
    ]);
  });
});
