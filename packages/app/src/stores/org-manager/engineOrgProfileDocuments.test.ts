import { expect, test } from "bun:test";
import {
  type ContainerNode,
  deriveStableDocumentId,
  getOrganizationProfileDocumentLocalId,
  ORGANIZATION_PROFILE_DOCUMENT_KIND,
  type Organizations,
} from "@tearleads/client-sdk";
import { loadEngineDocumentSummary } from "@tearleads/client-sdk/engine-workflows";
import {
  createTestTearleads,
  openEngineClientForTest,
} from "../../../test/helpers/engineIntegrationHarness";
import { ensureEngineOrganizationProfileDocument } from "./engineOrgProfileDocuments";

const ORGANIZATION_ID = "11111111-1111-4111-8111-111111111111";
const CONTAINER_ID = "22222222-2222-4222-8222-222222222222";

// Another device made the profile, and stopped before the directory named it.
// A second row here would hold the default name, which can win when the engine
// merges the two.
test("a profile that a folder listing brought is recorded, not made again", async () => {
  const client = await openEngineClientForTest();
  const tearleads = await createTestTearleads({
    authenticated: true,
    containerId: CONTAINER_ID,
    organizationId: ORGANIZATION_ID,
  });
  try {
    await client.dispatch({
      method: "upsertContainer",
      params: {
        displayName: "Organization Metadata",
        effectiveAccessLevel: "admin",
        id: CONTAINER_ID,
        organizationId: ORGANIZATION_ID,
      },
    });
    const preferredLocalId = getOrganizationProfileDocumentLocalId({
      organizationId: ORGANIZATION_ID,
    });
    const documentId = await deriveStableDocumentId(preferredLocalId);
    await client.dispatch({
      method: "saveDocument",
      params: {
        containerId: CONTAINER_ID,
        documentId,
        documentKind: ORGANIZATION_PROFILE_DOCUMENT_KIND,
        fields: { name: "Acme" },
        localId: documentId,
        organizationId: ORGANIZATION_ID,
        text: "",
      },
    });
    const recorded: Array<string | null> = [];
    const updateProfile: Organizations["updateProfile"] = async (next) => {
      recorded.push(next);
      return null;
    };
    await ensureEngineOrganizationProfileDocument({
      apiBaseUrl: "",
      client,
      ensureOrganizationMetadataContainer: async () =>
        ({ id: CONTAINER_ID }) as ContainerNode,
      infraOverlay: { dbStatus: "ready" } as never,
      organizationId: ORGANIZATION_ID,
      profileDocumentId: null,
      scopeActive: () => true,
      tearleads,
      updateProfile,
    });
    expect(recorded).toEqual([documentId]);
    expect(await loadEngineDocumentSummary(client, preferredLocalId)).toBe(
      null,
    );
    expect((await loadEngineDocumentSummary(client, documentId))?.title).toBe(
      "Acme",
    );
  } finally {
    tearleads.dispose();
    await client.close();
  }
});
