import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { createWasmTestEngineClient } from "../../../test/helpers/wasmTestEngine";
import { loadEngineProjectedContacts } from "./engineContactQueries";

const CONTACTS = "22222222-2222-4222-8222-222222222222";
const ORGANIZATION = "11111111-1111-4111-8111-111111111111";

async function openContactsClient() {
  const database = new Database(":memory:");
  const client = await createWasmTestEngineClient({ database });
  await client.dispatch({
    method: "upsertContainer",
    params: {
      displayName: "Contacts",
      effectiveAccessLevel: "admin",
      id: CONTACTS,
      organizationId: ORGANIZATION,
      rootLaneMember: true,
    },
  });
  return { client, database };
}

test("a contact is read-only for its access, not for its age", async () => {
  const { client, database } = await openContactsClient();
  try {
    // More than a listing without a limit returns.
    for (let index = 0; index < 210; index += 1) {
      await client.dispatch({
        method: "saveDocument",
        params: {
          containerId: CONTACTS,
          documentKind: "contact",
          fields: { firstName: `Person ${index}` },
          localId: `contact-${index}`,
          organizationId: ORGANIZATION,
          text: "",
        },
      });
    }
    database.run(
      "UPDATE documents SET effective_access_level = 'read' WHERE local_id = 'contact-7'",
    );
    const contacts = await loadEngineProjectedContacts(client, CONTACTS);
    expect(contacts).toHaveLength(210);
    expect(
      contacts.filter((contact) => !contact.canWrite).map(({ id }) => id),
    ).toEqual(["contact-7"]);
  } finally {
    await client.close();
  }
});

test("projected contacts include hydrated avatar metadata without opening document stores", async () => {
  const { client } = await openContactsClient();
  try {
    const avatarBytes = new Uint8Array([1, 2, 3, 4]);
    const avatarSha256 = new Bun.CryptoHasher("sha256")
      .update(avatarBytes)
      .digest("hex");
    await client.dispatch({
      bytes: avatarBytes,
      method: "writeBlob",
      storageKey: "storage-avatar-1",
    });
    await client.dispatch({
      method: "saveDocument",
      params: {
        attachments: [
          {
            blobId: "blob-avatar-1",
            byteLength: avatarBytes.byteLength,
            contentSha256: avatarSha256,
            mimeType: "image/webp",
            name: "ada.webp",
            slotId: "contact-photos:1",
            storageKey: "storage-avatar-1",
          },
        ],
        containerId: CONTACTS,
        documentKind: "contact",
        fields: {
          avatarPhotoSlotId: "contact-photos:1",
          firstName: "Ada",
        },
        localId: "contact-with-avatar",
        organizationId: ORGANIZATION,
        text: "",
      },
    });
    await client.dispatch({
      method: "saveDocument",
      params: {
        containerId: CONTACTS,
        documentKind: "contact",
        fields: { firstName: "Grace" },
        localId: "contact-no-avatar",
        organizationId: ORGANIZATION,
        text: "",
      },
    });

    const contacts = await loadEngineProjectedContacts(client, CONTACTS);
    const byId = new Map(contacts.map((entry) => [entry.id, entry]));
    expect(byId.get("contact-with-avatar")?.avatar).toEqual({
      byteLength: avatarBytes.byteLength,
      mimeType: "image/webp",
      storageKey: "storage-avatar-1",
    });
    expect(byId.get("contact-no-avatar")?.avatar).toBeUndefined();
  } finally {
    await client.close();
  }
});
