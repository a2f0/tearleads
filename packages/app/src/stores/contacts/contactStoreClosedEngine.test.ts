import { expect, test } from "bun:test";
import {
  createDomainScope,
  createEngineClient,
  type DocumentsRuntime,
  type EngineClientCommand,
  type EngineClientCommandResult,
  type Tearleads,
} from "@tearleads/client-sdk";
import { EngineClosedError } from "@tearleads/client-sdk/engine-workflows";
import { makeSessionSnapshot } from "../../../test/helpers/engine/documentSessionSnapshot";
import { getOrCreateContactsStore } from "./contactStore";
import { createContactsRuntimeForContainer } from "./useContactsStoreForContainer";

const CLOSED = [expect.any(EngineClosedError)];
const ADDRESS = {
  countryCode: "CH",
  extendedAddress: "",
  label: "Home",
  locality: "Bern",
  postalCode: "3000",
  region: "BE",
  street: "Marktgasse 1",
};
const ADA = {
  birthday: "",
  containerId: "contacts-1",
  documentId: null,
  effectiveAccessLevel: null,
  encapsulationPublicKey: null,
  firstName: "Ada",
  isSelf: false,
  lastName: "Lovelace",
  localId: "contact-1",
  nickname: "",
  updatedAt: "2026-01-01T00:00:00Z",
  userId: null,
};

/** Each look for the self contact asks for these two, one after the other. */
type Lookup = "aliases" | "known-ids";

function answerOf(command: EngineClientCommand): EngineClientCommandResult {
  switch (command.method) {
    case "listContacts":
      return { contacts: [ADA], kind: "contacts" };
    case "listContactIdentityCandidates":
      return { candidates: [], kind: "contactIdentityCandidates" };
    case "openDocumentSession":
      return {
        kind: "documentSessionSnapshot",
        snapshot: {
          ...makeSessionSnapshot(command.params.localId),
          containerId: ADA.containerId,
          documentKind: "contact",
          structuredFields: { firstName: ADA.firstName },
        },
      };
    case "closeDocumentSession":
      return {
        kind: "documentSessionClosed",
        result: {
          closed: true,
          discardedUnsavedEdits: false,
          localId: command.localId,
        },
      };
    default:
      throw new Error(`No ${command.method} in this test.`);
  }
}

/** Contacts over an engine that is closed at the command `closesAt` picks. */
async function openContacts(
  closesAt: (command: EngineClientCommand) => boolean = () => false,
) {
  const client = createEngineClient({
    async execute(command) {
      if (closesAt(command)) void client.close();
      return answerOf(command);
    },
  });
  const logged: unknown[] = [];
  const logError = (_message: unknown, error?: unknown) =>
    void logged.push(error);
  const domainScope = createDomainScope();
  const documents = {
    auth: { isAuthenticated: true, organizationId: "org-1", userId: "user-1" },
    crypto: { signingFingerprint: "fp-1" },
    infra: { dbStatus: "ready" },
    state: { containerId: "contacts-1", domainScope, events: [], online: true },
    util: { log: () => undefined, logError },
  } as unknown as DocumentsRuntime;
  const runtime = {
    ...createContactsRuntimeForContainer(
      {
        containerContents: { workflowRuntime: () => documents },
        logError,
      } as unknown as Tearleads,
      documents,
      undefined,
      undefined,
      undefined,
      client,
    ),
    listPendingWrites: async () => [],
    subscribeToPersistedDocuments: undefined,
  };
  const store = getOrCreateContactsStore(domainScope, runtime, {
    logError,
    resolveVerified: async (userId) => ({
      encapsulationKeyFingerprint: "enc-fp-1",
      encapsulationPublicKey: "enc-1",
      signingKeyFingerprint: "fp-1",
      signingPublicKey: "sig-1",
      userId,
    }),
  });
  store.updateRuntime(runtime);
  return { client, logged, store };
}

async function waitUntilReady(
  store: Awaited<ReturnType<typeof openContacts>>["store"],
) {
  while (!store.getSnapshot().ready) await Bun.sleep(1);
  await Bun.sleep(1);
}

test("contacts that are only shown log nothing when their engine is closed", async () => {
  const { logged, store } = await openContacts(
    ({ method }) => method === "listContacts",
  );
  await waitUntilReady(store);
  expect(store.getSnapshot().entries).toHaveLength(1);
  expect(logged).toEqual([]);
});

test("an edit of a contact whose engine was closed is logged as lost", async () => {
  const { client, logged, store } = await openContacts();
  await waitUntilReady(store);
  logged.length = 0;
  await client.close();
  expect(await store.updateContact("contact-1", { nickname: "A" })).toBe(false);
  expect(logged).toEqual(CLOSED);

  logged.length = 0;
  await expect(store.addContactAddress("contact-1", ADDRESS)).rejects.toThrow(
    "Contact addresses are not writable.",
  );
  expect(logged).toEqual(CLOSED);
});

/** Closes the engine while the queued write looks, or as it opens the contact. */
function closesInQueuedWrite(lookup: Lookup) {
  let looks = 0;
  return (command: EngineClientCommand) => {
    if (command.method !== "listContactIdentityCandidates") return false;
    const { documentId, localIds } = command.options ?? {};
    if (!documentId) return false;
    if ((localIds ? "known-ids" : "aliases") === lookup) looks += 1;
    return looks === 2;
  };
}

test.each(["aliases", "known-ids"] as const)(
  "only a self contact that the user asked for is logged when its engine is closed: %s",
  async (lookup) => {
    const background = await openContacts(closesInQueuedWrite(lookup));
    await waitUntilReady(background.store);
    background.logged.length = 0;
    expect(
      await background.store.ensureSelfContact({
        encapsulationPublicKey: "enc-1",
        userId: "user-1",
      }),
    ).toBeNull();
    expect(background.logged).toEqual([]);

    const requested = await openContacts(closesInQueuedWrite(lookup));
    await waitUntilReady(requested.store);
    requested.logged.length = 0;
    expect(await requested.store.importVerifiedUser("user-1")).toBeNull();
    expect(requested.logged).toEqual(CLOSED);
  },
);
