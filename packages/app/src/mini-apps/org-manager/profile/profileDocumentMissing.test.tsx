import { expect, spyOn, test } from "bun:test";
import {
  createEngineRuntimeShell,
  deriveStableDocumentId,
  ORGANIZATION_PROFILE_DOCUMENT_KIND,
} from "@tearleads/client-sdk";
import { render } from "@testing-library/react";
import { openWasmEngineClientForTest } from "../../../../test/helpers/engineIntegrationHarness";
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

for (const kind of ["roster", "organization"] as const) {
  test(`${kind} editor refuses a missing explicit pointer without creating a record`, async () => {
    const client = await openWasmEngineClientForTest();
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
          id: PROFILE_CONTAINER_ID,
          organizationId: PROFILE_ORGANIZATION_ID,
        },
      });
      await client.dispatch({
        method: "saveDocument",
        params: {
          containerId: PROFILE_CONTAINER_ID,
          documentKind:
            kind === "roster" ? "contact" : ORGANIZATION_PROFILE_DOCUMENT_KIND,
          localId: `existing-${kind}-profile`,
          text: "Existing profile",
        },
      });
      const before = await client.dispatch({ method: "listAllDocuments" });
      const missingId = await deriveStableDocumentId("missing-profile-pointer");
      const view = render(
        kind === "roster" ? (
          <RosterProfileEditor
            canEdit={true}
            isEditing={true}
            organizationId={PROFILE_ORGANIZATION_ID}
            user={profileEditorUser(missingId)}
          />
        ) : (
          <OrganizationProfileEditor
            canEdit={true}
            onNameChange={() => undefined}
            organizationId={PROFILE_ORGANIZATION_ID}
            pending={false}
            profileDocumentId={missingId}
          />
        ),
      );
      try {
        expect(
          await view.findByText(
            kind === "roster"
              ? ORG_MANAGER_LABELS.profileDocumentUnavailable
              : ORG_MANAGER_LABELS.organizationProfileUnavailable,
          ),
        ).toBeTruthy();
        expect(view.queryByRole("textbox")).toBeNull();
        const after = await client.dispatch({ method: "listAllDocuments" });
        expect(after).toEqual(before);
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
