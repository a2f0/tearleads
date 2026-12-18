import { afterEach, expect, test } from "bun:test";
import { runEngineRefreshRootLane } from "@tearleads/client-sdk/engine-workflows";
import type { ContainerSystemSlot } from "@tearleads/validators/containerSystemSlot";
import { act, cleanup, waitFor } from "@testing-library/react";
import {
  createWorkflowTransportHarness,
  makeBaseSyncStatus,
} from "../../../test/helpers/engineIntegrationHarness";
import {
  bootRealEngineAppRuntime,
  listEngineContainerDocumentIds,
  upsertEngineTestContainer,
} from "../../../test/helpers/rustEngineStoreTestHarness";
import { getSelfContactLocalId } from "../../stores/contacts/selfContact";
import { useDeviceFirstContainerContents } from "../../stores/device-first/DeviceFirstProvider";
import { useSystemBootstrap } from "./SystemBootstrapProvider";
import { useUserSystemContainers } from "./UserSystemContainersProvider";

afterEach(cleanup);

test("SystemBootstrapProvider provisions Contacts and self-contact cleanly in rust-engine local-only mode and converges without duplicates (#3946)", async () => {
  const captured: {
    bootstrap: ReturnType<typeof useSystemBootstrap> | null;
    contactsSlot: string | null;
    deviceFirst: ReturnType<typeof useDeviceFirstContainerContents> | null;
  } = {
    bootstrap: null,
    contactsSlot: null,
    deviceFirst: null,
  };

  function Probe() {
    captured.bootstrap = useSystemBootstrap();
    captured.deviceFirst = useDeviceFirstContainerContents();
    captured.contactsSlot =
      useUserSystemContainers().find((item) => item.kind === "contacts")
        ?.systemSlot ?? null;
    return null;
  }

  const booted = await bootRealEngineAppRuntime({
    autoProvisionEnabled: true,
    children: <Probe />,
    runtimePeerSeed: "wave8a-bootstrap-peer",
  });

  try {
    // 1. Local-only bootstrap reaches status === "ready", provisions one
    // Contacts container, and writes the auto self-contact into Rust SQLite.
    await waitFor(
      () => {
        expect(captured.bootstrap?.status).toBe("ready");
      },
      { timeout: 15_000 },
    );

    const containersRes = await booted.client.dispatch({
      method: "listContainers",
    });
    expect(containersRes.kind).toBe("containers");
    if (containersRes.kind !== "containers") return;
    const contactsFolders = containersRes.containers.filter(
      (container) =>
        container.parentId === booted.rootContainerId &&
        container.displayName === "Contacts",
    );
    expect(contactsFolders).toHaveLength(1);
    const localContacts = contactsFolders[0];
    expect(localContacts).toBeDefined();
    if (!localContacts) return;

    const fp = booted.tearleads.identity.signingFingerprint;
    expect(fp).toBeString();
    if (fp) {
      const rustContacts = await booted.client.dispatch({
        containerId: localContacts.id,
        method: "listContacts",
      });
      expect(rustContacts.kind).toBe("contacts");
      if (rustContacts.kind === "contacts") {
        expect(
          rustContacts.contacts.some(
            (contact) =>
              contact.localId === getSelfContactLocalId(fp) && contact.isSelf,
          ),
        ).toBe(true);
      }
    }

    // 2. Calling ensureSystemContainer again (promotion path) promotes the
    // existing local Contacts folder in place rather than creating a duplicate!
    const currentSlot = captured.contactsSlot;
    expect(currentSlot).toBeString();
    if (!currentSlot) return;

    await act(async () => {
      const promoted =
        await captured.deviceFirst?.containerStore.ensureSystemContainer(
          currentSlot as Parameters<
            NonNullable<
              typeof captured.deviceFirst
            >["containerStore"]["ensureSystemContainer"]
          >[0],
          "Contacts",
          { icon: "lucide:users" },
        );
      expect(promoted?.id).toBe(localContacts.id);
    });

    const afterPromotion = await booted.client.dispatch({
      method: "listContainers",
    });
    expect(afterPromotion.kind).toBe("containers");
    if (afterPromotion.kind === "containers") {
      const remainingContacts = afterPromotion.containers.filter(
        (container) =>
          container.parentId === booted.rootContainerId &&
          container.displayName === "Contacts",
      );
      expect(remainingContacts).toHaveLength(1);
      expect(remainingContacts[0]?.id).toBe(localContacts.id);
    }

    // 3. Reslotting a local-only legacy Contacts folder when a remote-backed
    // target Contacts folder exists migrates its documents and removes the
    // legacy duplicate without creating a second Contacts folder (#3946).
    const legacySlot = "contacts-legacy-v0" as ContainerSystemSlot;
    const legacyFolderId = "99999999-9999-4999-8999-999999999999";
    const remoteContactsId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const migratedDocId = "doc-legacy-contact-1";
    await upsertEngineTestContainer(booted.client, {
      displayName: "Contacts",
      id: legacyFolderId,
      organizationId: booted.organizationId,
      parentId: booted.rootContainerId,
      systemSlot: legacySlot,
    });
    await booted.client.dispatch({
      method: "saveDocument",
      params: {
        containerId: legacyFolderId,
        documentKind: "contact",
        fields: { firstName: "Legacy", lastName: "Entry" },
        localId: migratedDocId,
        organizationId: booted.organizationId,
        text: "",
      },
    });
    await upsertEngineTestContainer(booted.client, {
      displayName: "Contacts",
      id: remoteContactsId,
      metadataDocumentId: "meta-remote-contacts",
      organizationId: booted.organizationId,
      parentId: booted.rootContainerId,
      serverCreatedAt: "2026-04-01T00:00:00.000Z",
      systemSlot: "contacts-target-v2",
    });
    const reslotted =
      await captured.deviceFirst?.containerStore.reslotLocalSystemContainer?.(
        legacyFolderId,
        "contacts-target-v2" as ContainerSystemSlot,
      );
    expect(reslotted?.id).toBe(remoteContactsId);
    expect(
      await listEngineContainerDocumentIds(booted.client, remoteContactsId),
    ).toContain(migratedDocId);
  } finally {
    booted.unmount();
  }
}, 25_000);

test("runEngineRefreshRootLane confirms root listing only when rootListingConfirmedGeneration advances (#3946)", async () => {
  let currentGeneration = 2;
  let advanceOnRefresh = true;
  const harness = createWorkflowTransportHarness({
    onCommand: (command) => {
      if (command.method === "syncStatus") {
        return {
          kind: "syncStatus",
          status: makeBaseSyncStatus({
            rootListingConfirmed: true,
            rootListingConfirmedGeneration: currentGeneration,
            rootRefreshInProgress: false,
          }),
        };
      }
      if (command.method === "syncRefreshRootLane") {
        const startedStatus = makeBaseSyncStatus({
          rootListingConfirmed: true,
          rootListingConfirmedGeneration: currentGeneration,
          rootRefreshInProgress: true,
        });
        // Real `CoLocatedRustSyncEffectRunner.applyStatus` pushes the
        // `rootRefreshInProgress: true` status before any async completion.
        harness.emitSyncStatus(startedStatus);
        queueMicrotask(() => {
          if (advanceOnRefresh) currentGeneration += 1;
          harness.emitSyncStatus(
            makeBaseSyncStatus({
              rootListingConfirmed: advanceOnRefresh,
              rootListingConfirmedGeneration: currentGeneration,
              rootRefreshInProgress: false,
            }),
          );
        });
        return {
          kind: "syncStatus",
          status: startedStatus,
        };
      }
      throw new Error(`Unexpected command: ${command.method}`);
    },
  });

  try {
    expect(
      await runEngineRefreshRootLane(harness.client, {
        confirmRootChildListing: true,
        includeActiveRootChildLane: true,
        organizationId: "org-1",
      }),
    ).toBe(true);

    // Non-advancing / unconfirmed settlement returns false cleanly.
    advanceOnRefresh = false;
    expect(
      await runEngineRefreshRootLane(harness.client, {
        confirmRootChildListing: true,
        organizationId: "org-1",
      }),
    ).toBe(false);
  } finally {
    await harness.client.close();
  }
});
