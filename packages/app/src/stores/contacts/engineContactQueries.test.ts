import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { createWasmTestEngineClient } from "../../../test/helpers/wasmTestEngine";
import { loadEngineProjectedContacts } from "./engineContactQueries";

const CONTACTS = "22222222-2222-4222-8222-222222222222";
const ORGANIZATION = "11111111-1111-4111-8111-111111111111";

test("a contact is read-only for its access, not for its age", async () => {
  const database = new Database(":memory:");
  const client = await createWasmTestEngineClient({ database });
  try {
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
