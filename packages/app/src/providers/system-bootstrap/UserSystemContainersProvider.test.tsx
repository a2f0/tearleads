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

test("derives secret-keyed v2 Contacts for seedless devices and ignores synced v1 while keeping pre-enrollment v1 copies", async () => {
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
  // carries the v1 slot as a pre-enrollment fallback for offline local-only copies.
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
  expect(seedBackedContacts?.preEnrollmentSystemSlots).toHaveLength(1);
  const v1Slot = seedBackedContacts?.preEnrollmentSystemSlots?.[0] ?? null;
  expect(v1Slot).not.toBeNull();
  expect(v1Slot).not.toBe(seedBackedContacts?.systemSlot);

  // Offline pre-enrollment v1 Contacts container still resolves before promotion.
  const preEnrollmentV1Nodes = [
    {
      id: "offline-local-v1",
      organizationId: orgId,
      parentId: "root-1",
      syncState: { status: "local-only" as const },
      systemSlot: v1Slot,
    },
  ];
  expect(
    findExplorerSystemNode(
      preEnrollmentV1Nodes,
      seedBackedContacts
        ? SystemContainers.allUserSystemContainerSlots(seedBackedContacts)
        : null,
      orgId,
      "root-1",
    )?.id,
  ).toBe("offline-local-v1");
  expect(
    resolveActiveUserSystemContainerSlot(
      preEnrollmentV1Nodes,
      seedBackedContacts,
      orgId,
      "root-1",
    ),
  ).toBe(v1Slot);

  // Synced v1 folders are never adopted by seed-backed or seedless installs
  // once v2 is active (TLP-03-R14).
  const v2Slot = seedBackedContacts?.systemSlot ?? null;
  expect(v2Slot).not.toBeNull();
  const syncedV1OnlyNodes = [
    {
      id: "remote-synced-v1",
      name: SystemContainers.CONTACTS_CONTAINER_NAME,
      organizationId: orgId,
      parentId: "root-1",
      syncState: { status: "synced" as const },
      systemSlot: v1Slot,
    },
  ];
  expect(
    findUserSystemContainerNode(
      syncedV1OnlyNodes,
      seedBackedContacts,
      orgId,
      "root-1",
    ),
  ).toBeNull();
  expect(
    resolveActiveUserSystemContainerSlot(
      syncedV1OnlyNodes,
      seedBackedContacts,
      orgId,
      "root-1",
    ),
  ).toBe(v2Slot);

  // Current v2 slot always takes precedence over the pre-enrollment v1 slot,
  // and an offline local-only v1 Contacts node never shadows a synced v2
  // Contacts folder from the server.
  const bothV1AndV2Nodes = [
    {
      id: "remote-synced-v2",
      name: SystemContainers.CONTACTS_CONTAINER_NAME,
      organizationId: orgId,
      parentId: "root-1",
      syncState: { status: "synced" as const },
      systemSlot: v2Slot,
    },
    {
      id: "offline-local-v1",
      name: SystemContainers.CONTACTS_CONTAINER_NAME,
      organizationId: orgId,
      parentId: "root-1",
      syncState: { status: "local-only" as const },
      systemSlot: v1Slot,
    },
  ];
  expect(
    findUserSystemContainerNode(
      bothV1AndV2Nodes,
      seedBackedContacts,
      orgId,
      "root-1",
    )?.id,
  ).toBe("remote-synced-v2");
  expect(
    findUserSystemContainerNode(
      bothV1AndV2Nodes,
      seedlessContacts,
      orgId,
      "root-1",
    )?.id,
  ).toBe("remote-synced-v2");
  expect(
    resolveActiveUserSystemContainerSlot(
      bothV1AndV2Nodes,
      seedBackedContacts,
      orgId,
      "root-1",
    ),
  ).toBe(v2Slot);
  const visibleSlots = getExplorerVisibleSystemSlots(seedBacked, [], {
    contacts: v2Slot,
  });
  expect(v2Slot && visibleSlots.has(v2Slot)).toBe(true);
  expect(v1Slot && visibleSlots.has(v1Slot)).toBe(false);

  // Signed-out device without epoch-1 keys (for example after restoring a
  // backup offline on a new device) recognizes a restored synced v2 Contacts
  // folder under the verified root, but never across a different root.
  const signedOut = await SystemContainers.deriveUserSystemContainers({
    epoch1UserEncryptionSecretKey: null,
    organizationId: orgId,
    rootContainerId: "root-1",
    signingPrivateKey,
  });
  const signedOutContacts = SystemContainers.findUserSystemContainer(
    signedOut,
    "contacts",
  );
  expect(signedOutContacts?.awaitingEnrolledSlot).toBe(true);
  expect(signedOutContacts?.allowOfflineRestoredContactsLookup).toBe(true);
  const restoredSyncedV2 = [
    {
      id: "restored-synced-v2",
      name: SystemContainers.CONTACTS_CONTAINER_NAME,
      organizationId: orgId,
      parentId: "root-1",
      syncState: { status: "synced" as const },
      systemSlot: v2Slot,
    },
  ];
  expect(
    findUserSystemContainerNode(
      restoredSyncedV2,
      signedOutContacts,
      orgId,
      "root-1",
    )?.id,
  ).toBe("restored-synced-v2");
  expect(
    findUserSystemContainerNode(
      restoredSyncedV2,
      signedOutContacts,
      orgId,
      "other-local-root",
    ),
  ).toBeNull();

  // Signed-in sessions without epoch-1 keys never fall back to name matching,
  // so a co-admin in a shared organization cannot spoof Contacts by name.
  const signedInUnenrolled = await SystemContainers.deriveUserSystemContainers({
    epoch1UserEncryptionSecretKey: null,
    isAuthenticated: true,
    organizationId: "shared-org-id",
    rootContainerId: "shared-root",
    signingPrivateKey,
  });
  const signedInUnenrolledContacts = SystemContainers.findUserSystemContainer(
    signedInUnenrolled,
    "contacts",
  );
  expect(signedInUnenrolledContacts?.awaitingEnrolledSlot).toBe(true);
  expect(
    signedInUnenrolledContacts?.allowOfflineRestoredContactsLookup,
  ).toBeUndefined();
  expect(
    findUserSystemContainerNode(
      [
        {
          id: "spoofed-shared-contacts",
          name: SystemContainers.CONTACTS_CONTAINER_NAME,
          organizationId: "shared-org-id",
          parentId: "shared-root",
          syncState: { status: "synced" as const },
          systemSlot: v2Slot,
        },
      ],
      signedInUnenrolledContacts,
      "shared-org-id",
      "shared-root",
    ),
  ).toBeNull();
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
