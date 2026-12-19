import { expect, spyOn, test } from "bun:test";
import {
  createEngineRuntimeShell,
  deriveStableDocumentId,
  ORGANIZATION_PROFILE_DOCUMENT_KIND,
} from "@tearleads/client-sdk";
import { render } from "@testing-library/react";
import { openEngineClientForTest } from "../../../../test/helpers/engineIntegrationHarness";
import {
  installProfileEditorHost,
  PROFILE_CONTAINER_ID,
  PROFILE_ORGANIZATION_ID,
  profileEditorUser,
} from "../../../../test/helpers/org-manager/profileEditorHarness";
import * as UseIdentityEngineClient from "../../../providers/engine/useIdentityEngineClient";
import { RosterProfileEditor } from "../directory/RosterProfileEditor";
import { ORG_MANAGER_LABELS } from "../labels";
import { OrganizationProfileEditor } from "../organization/OrganizationProfileEditor";

/** More than the engine lists on its first page unless asked for more. */
const NEWER_DOCUMENTS = 250;

// Every device but the one that made a profile holds it under its document ID,
// as a folder listing brought it.
for (const kind of ["roster", "organization"] as const) {
  test(`the ${kind} editor opens a profile another device made, behind ${NEWER_DOCUMENTS} newer documents`, async () => {
    const client = await openEngineClientForTest();
    const sdk = createEngineRuntimeShell();
    sdk.network.setOnline(false);
    const engineSpy = spyOn(
      UseIdentityEngineClient,
      "useIdentityEngineClient",
    ).mockReturnValue(client);
    const restoreHost = installProfileEditorHost(sdk);
    try {
      await client.dispatch({
        method: "upsertContainer",
        params: {
          displayName: "Profile container",
          effectiveAccessLevel: "admin",
          id: PROFILE_CONTAINER_ID,
          organizationId: PROFILE_ORGANIZATION_ID,
        },
      });
      const documentId = await deriveStableDocumentId(`${kind}-profile`);
      await client.dispatch({
        method: "saveDocument",
        params: {
          containerId: PROFILE_CONTAINER_ID,
          documentId,
          documentKind:
            kind === "roster" ? "contact" : ORGANIZATION_PROFILE_DOCUMENT_KIND,
          fields: kind === "roster" ? { nickname: "Rosa" } : { name: "Rosa" },
          localId: documentId,
          text: "",
        },
      });
      for (let index = 0; index < NEWER_DOCUMENTS; index += 1) {
        await client.dispatch({
          method: "saveDocument",
          params: {
            containerId: PROFILE_CONTAINER_ID,
            localId: `newer-${index}`,
            text: "Newer",
          },
        });
      }
      const view = render(
        kind === "roster" ? (
          <RosterProfileEditor
            canEdit={true}
            isEditing={false}
            organizationId={PROFILE_ORGANIZATION_ID}
            user={profileEditorUser(documentId)}
          />
        ) : (
          <OrganizationProfileEditor
            canEdit={false}
            onNameChange={() => undefined}
            organizationId={PROFILE_ORGANIZATION_ID}
            pending={false}
            profileDocumentId={documentId}
          />
        ),
      );
      try {
        expect(await view.findByText("Rosa")).toBeTruthy();
        expect(
          view.queryByText(
            kind === "roster"
              ? ORG_MANAGER_LABELS.profileDocumentUnavailable
              : ORG_MANAGER_LABELS.organizationProfileUnavailable,
          ),
        ).toBeNull();
      } finally {
        view.unmount();
      }
    } finally {
      restoreHost();
      engineSpy.mockRestore();
      sdk.dispose();
      await client.close();
    }
  });
}
