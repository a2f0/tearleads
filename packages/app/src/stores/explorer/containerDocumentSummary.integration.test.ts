import { expect, test } from "bun:test";
import { createEngineDocumentQueries } from "@tearleads/client-sdk/engine-workflows";
import {
  createTestTearleads,
  openEngineClientForTest,
} from "../../../test/helpers/engineIntegrationHarness";

const ORGANIZATION_ID = "11111111-1111-4111-8111-111111111111";
const FOLDER_ID = "22222222-2222-4222-8222-222222222222";
const OTHER_FOLDER_ID = "33333333-3333-4333-8333-333333333333";
const DOCUMENT_ID = "44444444-4444-4444-8444-444444444444";
/** More than the engine lists on its first page unless asked for more. */
const NEWER_DOCUMENTS = 250;

test("a folder's document is found however many newer ones the folder holds", async () => {
  const client = await openEngineClientForTest();
  const tearleads = await createTestTearleads();
  try {
    for (const id of [FOLDER_ID, OTHER_FOLDER_ID]) {
      await client.dispatch({
        method: "upsertContainer",
        params: {
          displayName: "Folder",
          effectiveAccessLevel: "admin",
          id,
          organizationId: ORGANIZATION_ID,
        },
      });
    }
    const save = (localId: string, documentId?: string) =>
      client.dispatch({
        method: "saveDocument",
        params: {
          containerId: FOLDER_ID,
          ...(documentId ? { documentId } : {}),
          localId,
          organizationId: ORGANIZATION_ID,
          text: localId,
        },
      });
    await save("oldest", DOCUMENT_ID);
    for (let index = 0; index < NEWER_DOCUMENTS; index += 1) {
      await save(`newer-${index}`);
    }
    const queries = createEngineDocumentQueries(
      client,
      tearleads.containerContents.documentQueries(),
    );
    const load = (containerId: string) =>
      queries.loadContainerDocumentSummary({
        containerId,
        documentId: DOCUMENT_ID,
      });
    expect((await load(FOLDER_ID))?.id).toBe("oldest");
    expect(await load(OTHER_FOLDER_ID)).toBeNull();
  } finally {
    tearleads.dispose();
    await client.close();
  }
});
