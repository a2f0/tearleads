import { afterEach, expect, test } from "bun:test";
import { deriveOrganizationTrashSystemSlot } from "@tearleads/crypto";
import { act, cleanup, waitFor } from "@testing-library/react";
import {
  bootRealEngineAppRuntime,
  listEngineContainerDocumentIds,
  upsertEngineTestContainer,
} from "../../../test/helpers/engine/rustEngineStoreTestHarness";
import { useUserSystemContainers } from "../../providers/system-bootstrap/UserSystemContainersProvider";
import { ContactsProvider, useContacts } from "./ContactsProvider";
import { getSelfContactLocalId } from "./selfContact";
import { useContactsStoreForContainer } from "./useContactsStoreForContainer";

afterEach(cleanup);

test("ContactsProvider CRUD, addresses, self-contact, and move-to-Trash run through the real Rust engine with zero execSql", async () => {
  const captured: {
    contacts: ReturnType<typeof useContacts> | null;
    contactsContainerId: string | null;
    contactsSlot: string | null;
    directStore: ReturnType<typeof useContactsStoreForContainer> | null;
  } = {
    contacts: null,
    contactsContainerId: null,
    contactsSlot: null,
    directStore: null,
  };

  function Probe() {
    const sys = useUserSystemContainers();
    captured.contactsSlot =
      sys.find((item) => item.kind === "contacts")?.systemSlot ?? null;
    captured.contacts = useContacts();
    captured.directStore = useContactsStoreForContainer(
      captured.contactsContainerId,
    );
    return null;
  }

  const booted = await bootRealEngineAppRuntime({
    children: (
      <ContactsProvider>
        <Probe />
      </ContactsProvider>
    ),
    runtimePeerSeed: "wave8a-contacts-peer",
  });

  try {
    await waitFor(() => {
      expect(captured.contactsSlot).toBeString();
    });
    const contactsSlot = captured.contactsSlot;
    if (!contactsSlot) return;

    const contactsFolderId = "66666666-6666-4666-8666-666666666666";
    const trashFolderId = "77777777-7777-4777-8777-777777777777";
    captured.contactsContainerId = contactsFolderId;

    await act(async () => {
      await upsertEngineTestContainer(booted.client, {
        displayName: "Contacts",
        id: contactsFolderId,
        organizationId: booted.organizationId,
        parentId: booted.rootContainerId,
        systemSlot: contactsSlot,
      });
      await upsertEngineTestContainer(booted.client, {
        displayName: "Trash",
        id: trashFolderId,
        organizationId: booted.organizationId,
        parentId: booted.rootContainerId,
        systemSlot: deriveOrganizationTrashSystemSlot(booted.organizationId),
      });
    });

    await waitFor(
      () => {
        expect(captured.contacts?.ready).toBe(true);
        expect(captured.contacts?.canWrite).toBe(true);
      },
      { timeout: 10_000 },
    );

    // 1. createContact + updateContact
    let contactId: string | null = null;
    await act(async () => {
      contactId =
        (await captured.contacts?.createContact({
          firstName: "Katherine",
          lastName: "Johnson",
          nickname: "KJ",
        })) ?? null;
    });
    expect(contactId).toBeString();
    if (!contactId) return;

    await waitFor(() => {
      expect(
        captured.contacts?.entries.some(
          (e) => e.id === contactId && e.firstName === "Katherine",
        ),
      ).toBe(true);
    });

    let updated = false;
    await act(async () => {
      updated =
        (await captured.contacts?.updateContact(contactId as string, {
          nickname: "NASA Lead",
        })) ?? false;
    });
    expect(updated).toBe(true);

    // 2. addContactAddress + updateContactAddress + removeContactAddress
    let addressId: string | null = null;
    await act(async () => {
      addressId =
        (await captured.contacts?.addContactAddress(contactId as string, {
          countryCode: "US",
          extendedAddress: "",
          label: "Work",
          locality: "Hampton",
          postalCode: "23666",
          region: "VA",
          street: "1 NASA Dr",
        })) ?? null;
    });
    expect(addressId).toBeString();
    if (!addressId) return;

    await act(async () => {
      await captured.contacts?.updateContactAddress(
        contactId as string,
        addressId as string,
        { locality: "Newport News" },
      );
      await captured.contacts?.removeContactAddress(
        contactId as string,
        addressId as string,
      );
    });

    // Unretained store-level contact writes must close their transient Rust
    // interactive session once idle rather than leaking sessions in memory.
    await new Promise((resolve) => setTimeout(resolve, 50));
    const closedRes = await booted.client.dispatch({
      localId: contactId as string,
      method: "closeDocumentSession",
    });
    expect(closedRes.kind).toBe("documentSessionClosed");
    if (closedRes.kind === "documentSessionClosed") {
      expect(closedRes.result.closed).toBe(false);
    }

    // 3. ensureSelfContact (with deferRemoteSync: true) projects into Rust contacts!
    const fp = booted.tearleads.identity.signingFingerprint;
    expect(fp).toBeString();
    if (fp) {
      let selfId: string | null = null;
      await act(async () => {
        selfId =
          (await captured.directStore?.ensureSelfContact({
            deferRemoteSync: true,
            encapsulationPublicKey: null,
            localId: getSelfContactLocalId(fp),
            userId: null,
          })) ?? null;
      });
      expect(selfId ?? "").toBe(getSelfContactLocalId(fp));
      const rustContacts = await booted.client.dispatch({
        containerId: contactsFolderId,
        method: "listContacts",
      });
      expect(rustContacts.kind).toBe("contacts");
      if (rustContacts.kind === "contacts") {
        expect(
          rustContacts.contacts.some((c) => c.localId === selfId && c.isSelf),
        ).toBe(true);
      }
    }

    // 4. removeContact moves the contact document into Trash via relinkDocument
    await act(async () => {
      await captured.contacts?.removeContact(contactId as string);
    });
    expect(
      await listEngineContainerDocumentIds(booted.client, trashFolderId),
    ).toContain(contactId);
    expect(
      await listEngineContainerDocumentIds(booted.client, contactsFolderId),
    ).not.toContain(contactId);
  } finally {
    booted.unmount();
  }
}, 20_000);
