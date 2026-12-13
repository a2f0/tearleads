import { expect, test } from "bun:test";
import type { ContainerSystemSlot } from "@tearleads/validators/containerSystemSlot";
import {
  ROOT_CONTAINER_ID,
  TEST_SYSTEM_SLOT,
  withReadyStore,
} from "../../../../test/helpers/stores/deviceFirstSystemContainer";
import { deriveSystemContainerId } from "../../../workflows/container-contents/container-state/create/createChild";
import { defaultContainerContentsPersistence } from "../../../workflows/container-contents/containerPersistence";

const NEXT_SLOT =
  "sys_v1_ccccccccccccccccccccccccccccccccccccccccccc" as ContainerSystemSlot;

const LOCAL_ONLY = {
  deferRemoteBootstrap: true,
  deferRemoteSync: true,
  skipAdvancedManagedRoot: true,
} as const;

const offline = async () => null;

async function storedSlots(
  execSql: Parameters<
    typeof defaultContainerContentsPersistence.loadContainers
  >[0],
): Promise<Array<{ id: string; systemSlot: string | null }>> {
  const stored =
    await defaultContainerContentsPersistence.loadContainers(execSql);
  return stored
    .filter(({ container }) => container.parentId === ROOT_CONTAINER_ID)
    .map(({ container }) => ({
      id: container.id,
      systemSlot: container.systemSlot ?? null,
    }));
}

test("a never-uploaded system container moves to another slot under the same id", async () => {
  await withReadyStore(false, offline, async (store, execSql) => {
    const local = await store.ensureSystemContainer(
      TEST_SYSTEM_SLOT,
      "Contacts",
      { ...LOCAL_ONLY, icon: "theme:address-book" },
    );
    if (!local) throw new Error("The local system container was not made.");
    // Its id came from the slot it was made on, and stays that.
    expect(local.id).toBe(
      await deriveSystemContainerId({
        parentContainerId: ROOT_CONTAINER_ID,
        systemSlot: TEST_SYSTEM_SLOT,
      }),
    );

    const moved = await store.reslotLocalSystemContainer(local.id, NEXT_SLOT);

    expect(moved).toMatchObject({
      icon: "theme:address-book",
      id: local.id,
      name: "Contacts",
      parentId: ROOT_CONTAINER_ID,
      systemSlot: NEXT_SLOT,
    });
    expect(moved?.syncState.status).toBe("local-only");
    expect(await storedSlots(execSql)).toEqual([
      { id: local.id, systemSlot: NEXT_SLOT },
    ]);
    expect(
      store
        .getSnapshot()
        .nodes.filter((node) => node.systemSlot != null)
        .map((node) => [node.id, node.systemSlot]),
    ).toEqual([[local.id, NEXT_SLOT]]);
    expect(
      await defaultContainerContentsPersistence.listPendingCreateIntents(
        execSql,
      ),
    ).toEqual([]);
  });
});

test("the moved container is the one its new slot's ensure finds and queues", async () => {
  await withReadyStore(false, offline, async (store, execSql) => {
    const local = await store.ensureSystemContainer(
      TEST_SYSTEM_SLOT,
      "Contacts",
      LOCAL_ONLY,
    );
    if (!local) throw new Error("The local system container was not made.");
    await store.reslotLocalSystemContainer(local.id, NEXT_SLOT);

    const promoted = await store.ensureSystemContainer(NEXT_SLOT, "Contacts", {
      deferRemoteBootstrap: true,
      skipAdvancedManagedRoot: true,
    });

    // No second container: the queued create is the moved one's, and it
    // names the new slot when it is sent.
    expect(promoted?.id).toBe(local.id);
    expect(await storedSlots(execSql)).toEqual([
      { id: local.id, systemSlot: NEXT_SLOT },
    ]);
    const intents =
      await defaultContainerContentsPersistence.listPendingCreateIntents(
        execSql,
      );
    expect(intents.map((intent) => intent.containerId)).toEqual([local.id]);
  });
});

test("a system container whose create is queued keeps its slot", async () => {
  await withReadyStore(false, offline, async (store, execSql) => {
    const queued = await store.ensureSystemContainer(
      TEST_SYSTEM_SLOT,
      "Contacts",
      { deferRemoteBootstrap: true, skipAdvancedManagedRoot: true },
    );
    if (!queued) throw new Error("The local system container was not made.");
    expect(
      await defaultContainerContentsPersistence.listPendingCreateIntents(
        execSql,
      ),
    ).toHaveLength(1);

    // Its create may be in flight, or committed with the response lost.
    expect(
      await store.reslotLocalSystemContainer(queued.id, NEXT_SLOT),
    ).toBeNull();
    expect(await storedSlots(execSql)).toEqual([
      { id: queued.id, systemSlot: TEST_SYSTEM_SLOT },
    ]);
  });
});

test("a slot a sibling already holds is not taken twice", async () => {
  await withReadyStore(false, offline, async (store, execSql) => {
    const earlier = await store.ensureSystemContainer(
      TEST_SYSTEM_SLOT,
      "Contacts",
      LOCAL_ONLY,
    );
    const current = await store.ensureSystemContainer(
      NEXT_SLOT,
      "Contacts",
      LOCAL_ONLY,
    );
    if (!earlier || !current) throw new Error("The copies were not made.");

    expect(
      await store.reslotLocalSystemContainer(earlier.id, NEXT_SLOT),
    ).toBeNull();
    expect(
      (await storedSlots(execSql)).sort((a, b) => a.id.localeCompare(b.id)),
    ).toEqual(
      [
        { id: earlier.id, systemSlot: TEST_SYSTEM_SLOT },
        { id: current.id, systemSlot: NEXT_SLOT },
      ].sort((a, b) => a.id.localeCompare(b.id)),
    );
  });
});

test("only a system child can move slots, and a move to its own slot changes nothing", async () => {
  await withReadyStore(false, offline, async (store) => {
    const local = await store.ensureSystemContainer(
      TEST_SYSTEM_SLOT,
      "Contacts",
      LOCAL_ONLY,
    );
    const folder = await store.createChild(ROOT_CONTAINER_ID, "Notes");
    if (!local || !folder) throw new Error("The containers were not made.");

    expect(
      await store.reslotLocalSystemContainer(folder.id, NEXT_SLOT),
    ).toBeNull();
    expect(
      await store.reslotLocalSystemContainer(ROOT_CONTAINER_ID, NEXT_SLOT),
    ).toBeNull();
    expect(
      await store.reslotLocalSystemContainer("missing", NEXT_SLOT),
    ).toBeNull();
    expect(
      await store.reslotLocalSystemContainer(local.id, TEST_SYSTEM_SLOT),
    ).toMatchObject({ id: local.id, systemSlot: TEST_SYSTEM_SLOT });
  });
});
