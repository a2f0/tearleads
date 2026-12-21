import { afterEach, expect, mock, spyOn, test } from "bun:test";
import {
  findExplorerSystemNode,
  findUserSystemContainerNode,
  getExplorerVisibleSystemSlots,
  resolveActiveUserSystemContainerSlot,
} from "@tearleads/app-domain/stores/explorer/ExplorerSystemContainers";
import * as SystemContainers from "@tearleads/app-domain/stores/systemContainers";
import { act, cleanup, render, waitFor } from "@testing-library/react";
import { useEffect } from "react";
import * as TearleadsProvider from "../sdk/TearleadsProvider";
import {
  UserSystemContainersProvider,
  useUserSystemContainers,
} from "./UserSystemContainersProvider";

afterEach(() => {
  cleanup();
  mock.restore();
});

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

test("derives user system containers once per identity and organization for all consumers", async () => {
  const firstKey = new Uint8Array([1]);
  const secondKey = new Uint8Array([2]);
  let signingPrivateKey = firstKey;
  let organizationId = "first-org";
  const pendingByKey = new Map<
    Uint8Array,
    Deferred<ReadonlyArray<SystemContainers.UserSystemContainer>>
  >();
  const derive = spyOn(
    SystemContainers,
    "deriveUserSystemContainers",
  ).mockImplementation(({ signingPrivateKey: key }) => {
    const pending =
      deferred<ReadonlyArray<SystemContainers.UserSystemContainer>>();
    if (key) pendingByKey.set(key, pending);
    return pending.promise;
  });
  spyOn(TearleadsProvider, "useTearleadsRuntime").mockImplementation(
    () =>
      ({
        state: { containerId: "root", documentContainerId: "root" },
        auth: { organizationId },
        crypto: { signingKeyPair: { signingPrivateKey } },
      }) as ReturnType<typeof TearleadsProvider.useTearleadsRuntime>,
  );
  spyOn(TearleadsProvider, "useTearleads").mockReturnValue({
    logError: () => undefined,
  } as unknown as ReturnType<typeof TearleadsProvider.useTearleads>);
  const firstConsumerValues: Array<
    ReadonlyArray<SystemContainers.UserSystemContainer>
  > = [];
  const secondConsumerValues: Array<
    ReadonlyArray<SystemContainers.UserSystemContainer>
  > = [];
  const recordFirstConsumerValue = (
    value: ReadonlyArray<SystemContainers.UserSystemContainer>,
  ) => {
    firstConsumerValues.push(value);
  };
  const recordSecondConsumerValue = (
    value: ReadonlyArray<SystemContainers.UserSystemContainer>,
  ) => {
    secondConsumerValues.push(value);
  };

  function Probe({
    onValue,
  }: {
    onValue: (
      value: ReadonlyArray<SystemContainers.UserSystemContainer>,
    ) => void;
  }) {
    const value = useUserSystemContainers();
    useEffect(() => onValue(value), [onValue, value]);
    return null;
  }

  function Harness({ tick }: { tick: number }) {
    return (
      <UserSystemContainersProvider>
        <output>{tick}</output>
        <Probe onValue={recordFirstConsumerValue} />
        <Probe onValue={recordSecondConsumerValue} />
      </UserSystemContainersProvider>
    );
  }

  const view = render(<Harness tick={0} />);
  expect(derive).toHaveBeenCalledTimes(1);
  expect(firstConsumerValues[0]).toBe(secondConsumerValues[0]);

  const firstContainers: ReadonlyArray<SystemContainers.UserSystemContainer> = [
    {
      icon: null,
      kind: "contacts",
      name: "Contacts",
      provisionedAtOrganizationCreation: false,
      systemSlot:
        "sys_v1_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" as SystemContainers.UserSystemContainer["systemSlot"],
    },
  ];
  await act(async () => pendingByKey.get(firstKey)?.resolve(firstContainers));
  expect(firstConsumerValues.at(-1)).toBe(firstContainers);
  expect(secondConsumerValues.at(-1)).toBe(firstContainers);

  signingPrivateKey = secondKey;
  view.rerender(<Harness tick={1} />);
  expect(derive).toHaveBeenCalledTimes(2);
  expect(firstConsumerValues.at(-1)).toEqual([]);

  const secondContainers: ReadonlyArray<SystemContainers.UserSystemContainer> =
    [
      {
        icon: null,
        kind: "trash",
        name: "Trash",
        provisionedAtOrganizationCreation: true,
        systemSlot:
          "sys_v1_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" as SystemContainers.UserSystemContainer["systemSlot"],
      },
    ];
  await act(async () => pendingByKey.get(secondKey)?.resolve(secondContainers));
  expect(firstConsumerValues.at(-1)).toBe(secondContainers);
  expect(secondConsumerValues.at(-1)).toBe(secondContainers);
  organizationId = "second-org";
  view.rerender(<Harness tick={2} />);
  expect(derive).toHaveBeenCalledTimes(3);
  expect(derive.mock.lastCall?.[0].organizationId).toBe(organizationId);
  expect(secondConsumerValues.at(-1)).toEqual([]);
});

test("derives secret-keyed v2 Contacts for seedless devices and preserves existing v1 Contacts continuity", async () => {
  const epoch1Secret = new Uint8Array(32).fill(0x22);
  const signingPrivateKey = new Uint8Array(32).fill(0x11);
  const orgId = "11111111-1111-4111-8111-111111111111";

  // Seedless paired/recovered device has only epoch1UserEncryptionSecretKey.
  const seedless = await SystemContainers.deriveUserSystemContainers({
    epoch1UserEncryptionSecretKey: epoch1Secret,
    organizationId: orgId,
    rootContainerId: null,
    signingPrivateKey: null,
  });
  expect(seedless.map((item) => item.kind)).toEqual(["contacts", "trash"]);

  // Seed-backed enrolled device derives the exact same v2 Contacts slot AND
  // carries the v1 slot as a legacy fallback for existing accounts.
  const seedBacked = await SystemContainers.deriveUserSystemContainers({
    epoch1UserEncryptionSecretKey: epoch1Secret,
    organizationId: orgId,
    rootContainerId: null,
    signingPrivateKey,
  });
  const seedlessContacts = SystemContainers.findUserSystemContainer(
    seedless,
    "contacts",
  );
  const seedBackedContacts = SystemContainers.findUserSystemContainer(
    seedBacked,
    "contacts",
  );
  expect(seedlessContacts?.systemSlot).toBe(seedBackedContacts?.systemSlot);
  expect(seedBackedContacts?.legacySystemSlots).toHaveLength(1);
  const v1Slot = seedBackedContacts?.legacySystemSlots?.[0] ?? null;
  expect(v1Slot).not.toBeNull();
  expect(v1Slot).not.toBe(seedBackedContacts?.systemSlot);

  // Existing v1 Contacts container resolves without creating a second Contacts folder.
  const existingV1Nodes = [
    {
      id: "legacy-contacts-id",
      organizationId: orgId,
      parentId: "root-1",
      systemSlot: v1Slot,
    },
  ];
  expect(
    findExplorerSystemNode(
      existingV1Nodes,
      seedBackedContacts
        ? SystemContainers.allUserSystemContainerSlots(seedBackedContacts)
        : null,
      orgId,
      "root-1",
    )?.id,
  ).toBe("legacy-contacts-id");
  expect(
    resolveActiveUserSystemContainerSlot(
      existingV1Nodes,
      seedBackedContacts,
      orgId,
      "root-1",
    ),
  ).toBe(v1Slot);

  // Even if a v2 node also appears alongside an existing v1 Contacts folder,
  // legacy-first ordering keeps the existing v1 folder active.
  const bothV1AndV2Nodes = [
    {
      id: "v2-contacts-id",
      organizationId: orgId,
      parentId: "root-1",
      systemSlot: seedBackedContacts?.systemSlot ?? null,
    },
    ...existingV1Nodes,
  ];
  expect(
    findExplorerSystemNode(
      bothV1AndV2Nodes,
      seedBackedContacts
        ? SystemContainers.allUserSystemContainerSlots(seedBackedContacts)
        : null,
      orgId,
      "root-1",
    )?.id,
  ).toBe("legacy-contacts-id");
  expect(
    resolveActiveUserSystemContainerSlot(
      bothV1AndV2Nodes,
      seedBackedContacts,
      orgId,
      "root-1",
    ),
  ).toBe(v1Slot);

  // Seedless install (no signingPrivateKey, only v2 slot) joining an existing
  // v1 account in its personal org resolves the existing v1 Contacts folder
  // instead of creating a second v2 Contacts folder — zero split across devices.
  const existingV1NamedNodes = [
    {
      id: "legacy-contacts-id",
      name: SystemContainers.CONTACTS_CONTAINER_NAME,
      organizationId: orgId,
      parentId: "root-1",
      systemSlot: v1Slot,
    },
  ];
  expect(
    findUserSystemContainerNode(
      existingV1NamedNodes,
      seedlessContacts,
      orgId,
      "root-1",
      { allowLegacyPersonalContacts: true },
    )?.id,
  ).toBe("legacy-contacts-id");
  expect(
    resolveActiveUserSystemContainerSlot(
      existingV1NamedNodes,
      seedlessContacts,
      orgId,
      "root-1",
      { allowLegacyPersonalContacts: true },
    ),
  ).toBe(v1Slot);

  // Even if both v2 and legacy v1 nodes exist in the personal org, seedless
  // and seed-backed installs converge on the same legacy v1 Contacts folder.
  expect(
    findUserSystemContainerNode(
      [
        {
          id: "v2-contacts-id",
          name: SystemContainers.CONTACTS_CONTAINER_NAME,
          organizationId: orgId,
          parentId: "root-1",
          systemSlot: seedlessContacts?.systemSlot ?? null,
        },
        ...existingV1NamedNodes,
      ],
      seedlessContacts,
      orgId,
      "root-1",
      { allowLegacyPersonalContacts: true },
    )?.id,
  ).toBe("legacy-contacts-id");

  // In a shared/non-personal org, legacy name fallback is disabled so a
  // co-admin cannot spoof a Contacts folder under another system slot.
  expect(
    findUserSystemContainerNode(
      existingV1NamedNodes,
      seedlessContacts,
      orgId,
      "root-1",
      { allowLegacyPersonalContacts: false },
    ),
  ).toBeNull();

  // An offline local-only v1 Contacts node must never shadow a synced v2
  // Contacts folder from the server, and visible slots hide the inactive v1 slot.
  const v2Slot = seedBackedContacts?.systemSlot ?? null;
  expect(v2Slot).not.toBeNull();
  const localV1WithSyncedV2 = [
    {
      id: "offline-local-v1",
      name: SystemContainers.CONTACTS_CONTAINER_NAME,
      organizationId: orgId,
      parentId: "root-1",
      syncState: { status: "local-only" as const },
      systemSlot: v1Slot,
    },
    {
      id: "remote-synced-v2",
      name: SystemContainers.CONTACTS_CONTAINER_NAME,
      organizationId: orgId,
      parentId: "root-1",
      syncState: { status: "synced" as const },
      systemSlot: v2Slot,
    },
  ];
  expect(
    findUserSystemContainerNode(
      localV1WithSyncedV2,
      seedBackedContacts,
      orgId,
      "root-1",
      { allowLegacyPersonalContacts: true },
    )?.id,
  ).toBe("remote-synced-v2");
  expect(
    findUserSystemContainerNode(
      localV1WithSyncedV2,
      seedlessContacts,
      orgId,
      "root-1",
      { allowLegacyPersonalContacts: true },
    )?.id,
  ).toBe("remote-synced-v2");
  const visibleSlots = getExplorerVisibleSystemSlots(seedBacked, [], {
    contacts: v2Slot,
  });
  expect(v2Slot && visibleSlots.has(v2Slot)).toBe(true);
  expect(v1Slot && visibleSlots.has(v1Slot)).toBe(false);
});

test("derives identical v2 Contacts slot before and after key-epoch rotation (newest-first keyring)", async () => {
  const epoch1Secret = new Uint8Array(32).fill(0x31);
  const epoch2Secret = new Uint8Array(32).fill(0x32);
  let userEncryptionSecretKeys: readonly Uint8Array[] = [epoch1Secret];
  const orgId = "22222222-2222-4222-8222-222222222222";

  spyOn(TearleadsProvider, "useTearleadsRuntime").mockImplementation(
    () =>
      ({
        auth: { organizationId: orgId },
        crypto: {
          signingKeyPair: null,
          userEncryptionSecretKeys,
        },
        state: { containerId: "root-1", documentContainerId: "root-1" },
      }) as unknown as ReturnType<typeof TearleadsProvider.useTearleadsRuntime>,
  );
  spyOn(TearleadsProvider, "useTearleads").mockReturnValue({
    logError: () => undefined,
  } as unknown as ReturnType<typeof TearleadsProvider.useTearleads>);

  const observed: Array<ReadonlyArray<SystemContainers.UserSystemContainer>> =
    [];
  function Probe() {
    const value = useUserSystemContainers();
    useEffect(() => {
      if (value.length > 0) observed.push(value);
    }, [value]);
    return null;
  }

  function Harness({ tick }: { tick: number }) {
    return (
      <UserSystemContainersProvider>
        <output>{tick}</output>
        <Probe />
      </UserSystemContainersProvider>
    );
  }

  const view = render(<Harness tick={0} />);
  await waitFor(() => {
    expect(
      SystemContainers.findUserSystemContainer(
        observed.at(-1) ?? [],
        "contacts",
      )?.systemSlot,
    ).toBeDefined();
  });
  const beforeRotationSlot = SystemContainers.findUserSystemContainer(
    observed.at(-1) ?? [],
    "contacts",
  )?.systemSlot;
  expect(beforeRotationSlot).toBeDefined();

  // After a key-epoch rotation, `userEncryptionSecretKeys` is ordered newest-first
  // `[epoch2, epoch1]` (with freshly derived key bytes). The provider must still
  // select epoch 1 (`.at(-1)`) and derive the exact same v2 Contacts slot.
  const countBeforeRotation = observed.length;
  userEncryptionSecretKeys = [epoch2Secret, epoch1Secret.slice()];
  view.rerender(<Harness tick={1} />);
  await waitFor(() => {
    expect(observed.length).toBeGreaterThan(countBeforeRotation);
  });
  const afterRotationSlot = SystemContainers.findUserSystemContainer(
    observed.at(-1) ?? [],
    "contacts",
  )?.systemSlot;
  expect(afterRotationSlot).toBe(beforeRotationSlot);
});
