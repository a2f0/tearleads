import { expect, test } from "bun:test";
import { contactProjection } from "@tearleads/app-domain/document-projectors/contactProjectionSchema";
import { APP_DOCUMENT_PROJECTOR_DEFINITIONS } from "@tearleads/app-domain/document-types/projectors";
import type { ResolvedUserIdentity } from "@tearleads/client-sdk";
import {
  createDocumentsWorkflowRuntime,
  defaultDocumentsPersistence,
  openDocumentStore,
} from "@tearleads/client-sdk";
import { getSQLitePersistenceRuntime } from "@tearleads/client-sdk/sqlite";
import {
  generateKemSeedAndKeyPair,
  generateSigningSeedAndKeyPair,
  toFingerprint,
} from "@tearleads/crypto";
import { bytesToBase64 } from "@tearleads/encoding";
import { createMockApiClient } from "@tearleads/test-utils";
import { createSqlRuntimeBase } from "../../../test/helpers/createSqlRuntime";
import { waitForCondition } from "../../../test/helpers/waitForCondition";
import {
  type ContactsRuntime,
  createContactsStore,
  getSelfContactLocalId,
} from "./contactStore";

type SqlRuntimeBase = Awaited<ReturnType<typeof createSqlRuntimeBase>>;
const CONTACTS_CONTAINER_ID = "builtin-contacts-container";

async function createContactsRuntime(
  signingFingerprint = "self-signing-fingerprint",
): Promise<ContactsRuntime & { close: () => void }> {
  const runtimeBase: SqlRuntimeBase = await createSqlRuntimeBase(
    "contacts-store-test",
  );
  const { close, ...runtimeInputBase } = runtimeBase;
  const documents = createDocumentsWorkflowRuntime({
    ...runtimeInputBase,
    apiClient: createMockApiClient(),
    auth: {
      ...runtimeInputBase.auth,
      userId: "self-user",
    },
    crypto: { ...runtimeInputBase.crypto, signingFingerprint },
    infra: {
      ...runtimeInputBase.infra,
      documentProjectors: APP_DOCUMENT_PROJECTOR_DEFINITIONS,
    },
    state: {
      ...runtimeInputBase.state,
      containerId: CONTACTS_CONTAINER_ID,
    },
  });

  return {
    close,
    documents,
    listPendingWrites: async () => [],
    loadDocumentSummary: () => Promise.resolve(null),
    moveDocumentToTrash: () => Promise.resolve(null),
    openDocumentStore: (input) =>
      openDocumentStore(
        documents.state.domainScope,
        input.localId,
        documents,
        input.documentId ?? null,
        input.initialText,
        input.initialDocumentKind,
      ),
  };
}

test("contacts store persists contacts as documents with app-owned projections", async () => {
  const runtime = await createContactsRuntime();
  const peerKey: ResolvedUserIdentity = {
    encapsulationKeyFingerprint: "peer-encapsulation-fingerprint",
    encapsulationPublicKey: "peer-encapsulation-public-key",
    signingKeyFingerprint: "peer-signing-fingerprint",
    signingPublicKey: "peer-signing-public-key",
    userId: "peer-user-1",
  };
  const store = createContactsStore(runtime, {
    resolveVerified: async (userId) =>
      userId === peerKey.userId ? peerKey : null,
    logError: (message, cause) => {
      throw new Error(String(message), { cause });
    },
  });

  try {
    store.updateRuntime(runtime);
    await waitForCondition(
      () => store.getSnapshot().ready,
      "Contacts store did not initialize.",
    );

    const createdContactId = await store.createContact({
      firstName: "Ada",
      lastName: "Lovelace",
      nickname: "Countess",
      userId: "ada-user",
    });
    const [importedContactId, repeatedImportId] = await Promise.all([
      store.importVerifiedUser(peerKey.userId),
      store.importVerifiedUser(peerKey.userId),
    ]);

    if (!createdContactId) {
      throw new Error("Contact creation returned no id.");
    }
    if (!importedContactId) {
      throw new Error("Contact import returned no id.");
    }
    expect(importedContactId).not.toBe(peerKey.userId);
    expect(repeatedImportId).toBe(importedContactId);
    await waitForCondition(
      () =>
        store
          .getSnapshot()
          .entries.some((entry) => entry.firstName === "Ada") &&
        store
          .getSnapshot()
          .entries.some((entry) => entry.userId === peerKey.userId),
      "Contacts did not appear in the store snapshot.",
    );

    const { db } = getSQLitePersistenceRuntime(runtime.documents.infra.execSql);
    const contactProjections = await db
      .select({
        containerId: contactProjection.containerId,
        documentId: contactProjection.documentId,
        encapsulationPublicKey: contactProjection.encapsulationPublicKey,
        firstName: contactProjection.firstName,
        id: contactProjection.localId,
        lastName: contactProjection.lastName,
        nickname: contactProjection.nickname,
        userId: contactProjection.userId,
      })
      .from(contactProjection)
      .orderBy(contactProjection.localId);
    expect(contactProjections).toHaveLength(2);
    expect(contactProjections).toContainEqual({
      containerId: CONTACTS_CONTAINER_ID,
      documentId: null,
      encapsulationPublicKey: null,
      firstName: "Ada",
      id: createdContactId,
      lastName: "Lovelace",
      nickname: "Countess",
      userId: "ada-user",
    });
    expect(contactProjections).toContainEqual({
      containerId: CONTACTS_CONTAINER_ID,
      documentId: null,
      encapsulationPublicKey: peerKey.encapsulationPublicKey,
      firstName: "",
      id: importedContactId,
      lastName: "",
      nickname: "",
      userId: peerKey.userId,
    });

    const documentProjections = await defaultDocumentsPersistence.listDocuments(
      runtime.documents.infra.execSql,
    );
    expect(documentProjections).toHaveLength(2);
    expect(
      documentProjections
        .map((row) => ({
          documentKind: row.documentKind,
          containerId: row.containerId,
          id: row.id,
          title: row.title,
        }))
        .sort((left, right) => left.id.localeCompare(right.id)),
    ).toEqual(
      expect.arrayContaining([
        {
          containerId: CONTACTS_CONTAINER_ID,
          documentKind: "contact",
          id: createdContactId,
          title: "Countess",
        },
        {
          containerId: CONTACTS_CONTAINER_ID,
          documentKind: "contact",
          id: importedContactId,
          title: "Untitled contact",
        },
      ]),
    );
  } finally {
    runtime.close();
  }
});

test("contacts store imports self keys without a synthetic nickname", async () => {
  const runtime = await createContactsRuntime();
  const selfKey: ResolvedUserIdentity = {
    encapsulationKeyFingerprint: "self-encapsulation-fingerprint",
    encapsulationPublicKey: "self-encapsulation-public-key",
    signingKeyFingerprint: "self-signing-fingerprint",
    signingPublicKey: "self-signing-public-key",
    userId: "self-user",
  };
  const store = createContactsStore(runtime, {
    resolveVerified: async (userId) =>
      userId === selfKey.userId ? selfKey : null,
    logError: (message, cause) => {
      throw new Error(String(message), { cause });
    },
  });

  try {
    store.updateRuntime(runtime);
    await waitForCondition(
      () => store.getSnapshot().ready,
      "Contacts store did not initialize.",
    );

    const contactId = await store.importVerifiedUser(selfKey.userId);
    if (!contactId) throw new Error("Self contact import returned no id.");
    expect(contactId).not.toBe(selfKey.userId);

    await waitForCondition(
      () => store.getSnapshot().entries.some((entry) => entry.id === contactId),
      "Self contact did not appear in the store snapshot.",
    );

    expect(store.getSnapshot().entries).toContainEqual({
      canWrite: true,
      documentId: null,
      rows: [],
      syncing: false,
      encapsulationPublicKey: selfKey.encapsulationPublicKey,
      firstName: "",
      id: contactId,
      isSelf: true,
      lastName: "",
      nickname: "",
      userId: selfKey.userId,
    });

    const documentProjections = await defaultDocumentsPersistence.listDocuments(
      runtime.documents.infra.execSql,
    );
    expect(documentProjections).toContainEqual(
      expect.objectContaining({
        id: contactId,
        title: "Untitled contact",
      }),
    );
  } finally {
    runtime.close();
  }
});

test("contacts store ensures self contact from deterministic local identity", async () => {
  const encapsulationKeyPair = generateKemSeedAndKeyPair();
  const signingKeyPair = generateSigningSeedAndKeyPair();
  const selfKey: ResolvedUserIdentity = {
    encapsulationKeyFingerprint: await toFingerprint(
      encapsulationKeyPair.publicKey,
    ),
    encapsulationPublicKey: bytesToBase64(encapsulationKeyPair.publicKey),
    signingKeyFingerprint: await toFingerprint(signingKeyPair.signingPublicKey),
    signingPublicKey: bytesToBase64(signingKeyPair.signingPublicKey),
    userId: "self-user",
  };
  const runtime = await createContactsRuntime(selfKey.signingKeyFingerprint);
  const store = createContactsStore(runtime, {
    resolveVerified: async () => {
      throw new Error("unexpected remote self key fetch");
    },
    getLocalUserIdentity: async (userId) =>
      userId === selfKey.userId ? selfKey : null,
    logError: (message, cause) => {
      throw new Error(String(message), { cause });
    },
  });

  try {
    store.updateRuntime(runtime);
    await waitForCondition(
      () => store.getSnapshot().ready,
      "Contacts store did not initialize.",
    );

    const selfContactId = getSelfContactLocalId(selfKey.signingKeyFingerprint);
    const provisionalContactId = await store.ensureSelfContact({
      encapsulationPublicKey: selfKey.encapsulationPublicKey,
      localId: selfContactId,
    });
    expect(provisionalContactId).toBe(selfContactId);

    await waitForCondition(
      () =>
        store
          .getSnapshot()
          .entries.some(
            (entry) => entry.id === selfContactId && entry.userId === null,
          ),
      "Self contact did not appear in the store snapshot.",
    );

    const registeredContactId = await store.ensureSelfContact({
      encapsulationPublicKey: selfKey.encapsulationPublicKey,
      localId: selfContactId,
      userId: selfKey.userId,
    });
    expect(registeredContactId).toBe(selfContactId);

    expect(store.getSnapshot().entries).toContainEqual({
      canWrite: true,
      documentId: null,
      rows: [],
      syncing: false,
      encapsulationPublicKey: selfKey.encapsulationPublicKey,
      firstName: "",
      id: selfContactId,
      isSelf: true,
      lastName: "",
      nickname: "",
      userId: selfKey.userId,
    });

    const { db } = getSQLitePersistenceRuntime(runtime.documents.infra.execSql);
    const contactProjections = await db
      .select({
        containerId: contactProjection.containerId,
        id: contactProjection.localId,
        isSelf: contactProjection.isSelf,
        userId: contactProjection.userId,
      })
      .from(contactProjection);
    expect(contactProjections).toEqual([
      {
        containerId: CONTACTS_CONTAINER_ID,
        id: selfContactId,
        isSelf: 1,
        userId: selfKey.userId,
      },
    ]);
  } finally {
    runtime.close();
  }
});

test("contacts store does not reseed a You nickname for existing self contacts", async () => {
  const runtime = await createContactsRuntime();
  const selfKey: ResolvedUserIdentity = {
    encapsulationKeyFingerprint: "self-encapsulation-fingerprint",
    encapsulationPublicKey: "self-encapsulation-public-key",
    signingKeyFingerprint: "self-signing-fingerprint",
    signingPublicKey: "self-signing-public-key",
    userId: "self-user",
  };
  const store = createContactsStore(runtime, {
    resolveVerified: async (userId) =>
      userId === selfKey.userId ? selfKey : null,
    logError: (message, cause) => {
      throw new Error(String(message), { cause });
    },
  });

  try {
    store.updateRuntime(runtime);
    await waitForCondition(
      () => store.getSnapshot().ready,
      "Contacts store did not initialize.",
    );

    const distinctContactId = await store.createContact({
      firstName: "Local",
      lastName: "User",
      nickname: "",
      userId: selfKey.userId,
    });
    if (!distinctContactId) throw new Error("Missing same-user contact");
    const execSql = runtime.documents.infra.execSql;
    const distinctBefore =
      await defaultDocumentsPersistence.loadHistoryRestoreState(
        execSql,
        distinctContactId,
      );
    expect(distinctBefore).not.toBeNull();

    const importedContactId = await store.importVerifiedUser(selfKey.userId);
    const canonicalId = getSelfContactLocalId(selfKey.signingKeyFingerprint);
    expect(importedContactId).toBe(canonicalId);
    expect(importedContactId).not.toBe(distinctContactId);
    for (const nickname of ["Chosen nickname", ""]) {
      await store.updateContact(canonicalId, { nickname });
      expect(await store.importVerifiedUser(selfKey.userId)).toBe(canonicalId);
      expect(
        await store.ensureSelfContact({
          localId: canonicalId,
          userId: selfKey.userId,
          encapsulationPublicKey: selfKey.encapsulationPublicKey,
          deferRemoteSync: true,
        }),
      ).toBe(canonicalId);
      expect(
        store.getSnapshot().entries.find((entry) => entry.id === canonicalId)
          ?.nickname,
      ).toBe(nickname);
      const projections =
        await defaultDocumentsPersistence.listDocuments(execSql);
      expect(projections.find((entry) => entry.id === canonicalId)?.title).toBe(
        nickname || "Untitled contact",
      );
    }
    expect(
      await defaultDocumentsPersistence.loadHistoryRestoreState(
        execSql,
        distinctContactId,
      ),
    ).toEqual(distinctBefore);
    expect(
      store
        .getSnapshot()
        .entries.find((entry) => entry.id === distinctContactId),
    ).toMatchObject({
      firstName: "Local",
      lastName: "User",
      nickname: "",
      isSelf: false,
    });
  } finally {
    runtime.close();
  }
});

test("contacts store keeps live snapshots in projection order", async () => {
  const runtime = await createContactsRuntime();
  const store = createContactsStore(runtime, {
    resolveVerified: async () => null,
    logError: (message, cause) => {
      throw new Error(String(message), { cause });
    },
  });

  try {
    store.updateRuntime(runtime);
    await waitForCondition(
      () => store.getSnapshot().ready,
      "Contacts store did not initialize.",
    );

    await store.createContact({ firstName: "Alice", lastName: "Zephyr" });
    await store.createContact({
      firstName: "Carol",
      lastName: "Yellow",
      nickname: "Ace",
    });
    await store.createContact({ firstName: "Bob", lastName: "Yellow" });

    await waitForCondition(
      () => store.getSnapshot().entries.length === 3,
      "Contacts did not appear in the store snapshot.",
    );

    expect(
      store
        .getSnapshot()
        .entries.map(
          (entry) => entry.nickname || `${entry.firstName} ${entry.lastName}`,
        ),
    ).toEqual(["Ace", "Bob Yellow", "Alice Zephyr"]);
  } finally {
    runtime.close();
  }
});
