import { afterEach, expect, test } from "bun:test";
import { openReadyContainerTree } from "@tearleads/app-domain/document-types/continuity/contactsContainer";
import { captureContinuityScope } from "@tearleads/app-domain/document-types/continuity/continuityScope";
import { APP_DOCUMENT_PROJECTOR_DEFINITIONS } from "@tearleads/app-domain/document-types/projectors";
import {
  CONTACTS_CONTAINER_ICON,
  CONTACTS_CONTAINER_NAME,
  deriveUserSystemContainers,
  findUserSystemContainer,
} from "@tearleads/app-domain/stores/systemContainers";
import { getOrCreateDomainSyncCoordinator } from "@tearleads/client-sdk";
import { createTestExecSql } from "@tearleads/test-utils";
import { createHeadlessApiClient } from "../../../test/helpers/headlessApiClient";
import {
  MOCK_SERVER_RESET_TIMEOUT_MS,
  resetMockServer,
  useTestApiAppHandlers,
} from "../../../test/helpers/msw/server";
import { loadProjectedContacts } from "../../stores/contacts/contactProjection";
import { getSelfContactLocalId } from "../../stores/contacts/selfContact";
import { migrateLocalLegacyContactsContainer } from "./migrateLocalLegacyContacts";

afterEach(resetMockServer, MOCK_SERVER_RESET_TIMEOUT_MS);

test("migrates offline contacts from local-only v1 Contacts into synced v2 Contacts and drains v1", async () => {
  useTestApiAppHandlers();
  const db = await createTestExecSql("migrate-legacy-v1-contacts");
  const sdk = await createHeadlessApiClient(
    db.execSql,
    "migrate-legacy-v1-contacts",
    { documentProjectors: APP_DOCUMENT_PROJECTOR_DEFINITIONS },
  );

  try {
    const runtime = sdk.runtime.input();
    const epoch1Key = runtime.crypto.userEncryptionSecretKeys?.at(-1) ?? null;
    const signingKey = sdk.identity.signingKeyPair?.signingPrivateKey ?? null;
    const signingFingerprint = sdk.identity.signingFingerprint;
    if (!epoch1Key || !signingKey || !signingFingerprint) {
      throw new Error("Expected enrolled signing and user encryption keys.");
    }
    const systemContainers = await deriveUserSystemContainers({
      epoch1UserEncryptionSecretKey: epoch1Key,
      organizationId: sdk.session.organizationId,
      rootContainerId: sdk.session.containerId,
      signingPrivateKey: signingKey,
    });
    const contactsSpec = findUserSystemContainer(systemContainers, "contacts");
    const v1Slot = contactsSpec?.legacySystemSlots?.[0] ?? null;
    if (!contactsSpec || !v1Slot) {
      throw new Error("Expected both v2 and legacy v1 Contacts slots.");
    }

    const tree = await openReadyContainerTree(sdk, captureContinuityScope(sdk));
    const remoteV2 = await tree.ensureSystemContainer(
      contactsSpec.systemSlot,
      CONTACTS_CONTAINER_NAME,
      { icon: CONTACTS_CONTAINER_ICON },
    );
    const localV1 = await tree.ensureSystemContainer(
      v1Slot,
      CONTACTS_CONTAINER_NAME,
      { deferRemoteSync: true, icon: CONTACTS_CONTAINER_ICON },
    );
    if (!remoteV2 || !localV1) {
      throw new Error("Expected both remote v2 and local v1 Contacts nodes.");
    }

    const links = sdk.containerContents.documentLinks();
    const selfLocalId = getSelfContactLocalId(signingFingerprint);
    const autoSelf = links.openDocument({
      containerId: localV1.id,
      createIfMissing: true,
      initialDocumentKind: "contact",
      initialStructuredFields: { isSelf: "true" },
      localId: selfLocalId,
      remoteSyncMode: "on-demand",
    });
    expect(await autoSelf.ensureInitialized()).toBe(true);

    const offlineContact = links.openDocument({
      containerId: localV1.id,
      createIfMissing: true,
      initialDocumentKind: "contact",
      initialStructuredFields: { firstName: "Offline", lastName: "Alice" },
      localId: "offline-alice-contact",
      remoteSyncMode: "on-demand",
    });
    expect(await offlineContact.ensureInitialized()).toBe(true);

    expect(
      await migrateLocalLegacyContactsContainer({
        isCurrent: () => true,
        localLegacyContainerId: localV1.id,
        signingFingerprint,
        targetContactsContainerId: remoteV2.id,
        tearleads: sdk,
      }),
    ).toBe(true);

    const coordinator = getOrCreateDomainSyncCoordinator(
      sdk.runtime.input().state.domainScope,
    );
    expect(await coordinator.waitForIdle({ timeoutMs: 15_000 })).toBe(true);

    // Offline Alice moved into synced v2 Contacts and synced to the server.
    const syncedAlice = await sdk.containerContents
      .documentQueries()
      .loadDocumentSummary("offline-alice-contact");
    expect(syncedAlice?.containerId).toBe(remoteV2.id);
    expect(syncedAlice?.documentId).toBeTruthy();
    const v2Contacts = await loadProjectedContacts(db.execSql, remoteV2.id);
    expect(
      v2Contacts.some(
        (entry) => entry.firstName === "Offline" && entry.lastName === "Alice",
      ),
    ).toBe(true);
    // Unedited auto-provisioned self contact was discarded instead of duplicating.
    expect(v2Contacts.some((entry) => entry.id === selfLocalId)).toBe(false);
    // Local-only legacy v1 container now holds zero remaining contacts.
    const remainingV1 = await sdk.containerContents
      .documentQueries()
      .listContainerDocumentSidebarWindow({
        containerId: localV1.id,
        limit: 10,
        offset: 0,
      });
    expect(remainingV1.totalCount).toBe(0);
  } finally {
    sdk.dispose();
    db.close();
  }
}, 30_000);

test("preserves an offline self contact with user edits instead of discarding it", async () => {
  useTestApiAppHandlers();
  const db = await createTestExecSql("migrate-legacy-v1-edited-self");
  const sdk = await createHeadlessApiClient(
    db.execSql,
    "migrate-legacy-v1-edited-self",
    { documentProjectors: APP_DOCUMENT_PROJECTOR_DEFINITIONS },
  );

  try {
    const runtime = sdk.runtime.input();
    const epoch1Key = runtime.crypto.userEncryptionSecretKeys?.at(-1) ?? null;
    const signingKey = sdk.identity.signingKeyPair?.signingPrivateKey ?? null;
    const signingFingerprint = sdk.identity.signingFingerprint;
    if (!epoch1Key || !signingKey || !signingFingerprint) {
      throw new Error("Expected enrolled signing and user encryption keys.");
    }
    const systemContainers = await deriveUserSystemContainers({
      epoch1UserEncryptionSecretKey: epoch1Key,
      organizationId: sdk.session.organizationId,
      rootContainerId: sdk.session.containerId,
      signingPrivateKey: signingKey,
    });
    const contactsSpec = findUserSystemContainer(systemContainers, "contacts");
    const v1Slot = contactsSpec?.legacySystemSlots?.[0] ?? null;
    if (!contactsSpec || !v1Slot) {
      throw new Error("Expected both v2 and legacy v1 Contacts slots.");
    }

    const tree = await openReadyContainerTree(sdk, captureContinuityScope(sdk));
    const remoteV2 = await tree.ensureSystemContainer(
      contactsSpec.systemSlot,
      CONTACTS_CONTAINER_NAME,
      { icon: CONTACTS_CONTAINER_ICON },
    );
    const localV1 = await tree.ensureSystemContainer(
      v1Slot,
      CONTACTS_CONTAINER_NAME,
      { deferRemoteSync: true, icon: CONTACTS_CONTAINER_ICON },
    );
    if (!remoteV2 || !localV1) {
      throw new Error("Expected both remote v2 and local v1 Contacts nodes.");
    }

    const selfLocalId = getSelfContactLocalId(signingFingerprint);
    const editedSelf = sdk.containerContents.documentLinks().openDocument({
      containerId: localV1.id,
      createIfMissing: true,
      initialDocumentKind: "contact",
      initialStructuredFields: {
        firstName: "Maya",
        isSelf: "true",
        lastName: "Reyes",
      },
      localId: selfLocalId,
      remoteSyncMode: "on-demand",
    });
    expect(await editedSelf.ensureInitialized()).toBe(true);

    expect(
      await migrateLocalLegacyContactsContainer({
        isCurrent: () => true,
        localLegacyContainerId: localV1.id,
        signingFingerprint,
        targetContactsContainerId: remoteV2.id,
        tearleads: sdk,
      }),
    ).toBe(true);

    const v2Contacts = await loadProjectedContacts(db.execSql, remoteV2.id);
    expect(
      v2Contacts.some(
        (entry) =>
          entry.id === selfLocalId &&
          entry.firstName === "Maya" &&
          entry.lastName === "Reyes",
      ),
    ).toBe(true);
    const remainingV1 = await sdk.containerContents
      .documentQueries()
      .listContainerDocumentSidebarWindow({
        containerId: localV1.id,
        limit: 10,
        offset: 0,
      });
    expect(remainingV1.totalCount).toBe(0);
  } finally {
    sdk.dispose();
    db.close();
  }
}, 30_000);
