import { expect, spyOn, test } from "bun:test";
import {
  type ContainerNode,
  createEngineRuntimeShell,
  deriveStableDocumentId,
  ORGANIZATION_PROFILE_DOCUMENT_KIND,
} from "@tearleads/client-sdk";
import { act, render } from "@testing-library/react";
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

for (const mode of ["bound", "unbound"] as const) {
  test(`the organization editor recovers when Organization Metadata root is listed late (${mode})`, async () => {
    const client = await openEngineClientForTest();
    const sdk = createEngineRuntimeShell();
    sdk.network.setOnline(false);
    const engineSpy = spyOn(
      UseIdentityEngineClient,
      "useIdentityEngineClient",
    ).mockReturnValue(client);
    const listeners = new Set<() => void>();
    let listedContainer: ContainerNode | null = null;
    const documentId = await deriveStableDocumentId(`late-org-${mode}`);
    const metadataContainer: ContainerNode = {
      id: PROFILE_CONTAINER_ID,
      kind: "container",
      name: "Organization Metadata",
      organizationId: PROFILE_ORGANIZATION_ID,
      parentId: null,
      syncState: {
        category: null,
        lastError: null,
        pendingAttachmentBytes: 0,
        pendingAttachmentCount: 0,
        pendingUpdateCount: 0,
        refusalCode: null,
        status: "synced",
      },
    };
    const restoreHost = installProfileEditorHost(sdk, {
      ensureOrganizationMetadataContainer: async () => listedContainer,
      ensureOrganizationProfileDocument: async () =>
        listedContainer ? documentId : null,
      subscribeToContainers: (listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    });
    try {
      await client.dispatch({
        method: "upsertContainer",
        params: {
          displayName: "Organization Metadata",
          effectiveAccessLevel: "admin",
          id: PROFILE_CONTAINER_ID,
          organizationId: PROFILE_ORGANIZATION_ID,
        },
      });
      await client.dispatch({
        method: "saveDocument",
        params: {
          containerId: PROFILE_CONTAINER_ID,
          documentId,
          documentKind: ORGANIZATION_PROFILE_DOCUMENT_KIND,
          fields: { name: "Acme Late Root" },
          localId: documentId,
          text: "",
        },
      });

      const view = render(
        <OrganizationProfileEditor
          canEdit={mode === "unbound"}
          onNameChange={() => undefined}
          organizationId={PROFILE_ORGANIZATION_ID}
          pending={false}
          profileDocumentId={mode === "bound" ? documentId : null}
        />,
      );
      try {
        // Container is not listed yet: editor stays loading, never stuck unavailable.
        await Promise.resolve();
        expect(
          view.queryByText(ORG_MANAGER_LABELS.organizationProfileUnavailable),
        ).toBeNull();

        // Once the independent root is listed, subscribeToContainers triggers recovery.
        listedContainer = metadataContainer;
        act(() => {
          for (const listener of listeners) listener();
        });
        expect(
          mode === "bound"
            ? await view.findByText("Acme Late Root")
            : await view.findByDisplayValue("Acme Late Root"),
        ).toBeTruthy();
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

test("a non-admin member viewing an unbound self roster entry sees unavailable instead of an endless spinner", async () => {
  const client = await openEngineClientForTest();
  const sdk = createEngineRuntimeShell();
  sdk.network.setOnline(false);
  const engineSpy = spyOn(
    UseIdentityEngineClient,
    "useIdentityEngineClient",
  ).mockReturnValue(client);
  const restoreHost = installProfileEditorHost(sdk, {
    ensureRosterProfileContainer: async () => ({
      effectiveAccessLevel: "read",
      id: PROFILE_CONTAINER_ID,
      kind: "container",
      name: "Roster Profiles",
      organizationId: PROFILE_ORGANIZATION_ID,
      parentId: null,
      syncState: {
        category: null,
        lastError: null,
        pendingAttachmentBytes: 0,
        pendingAttachmentCount: 0,
        pendingUpdateCount: 0,
        refusalCode: null,
        status: "synced",
      },
    }),
  });
  try {
    const view = render(
      <RosterProfileEditor
        canEdit={false}
        isEditing={false}
        organizationId={PROFILE_ORGANIZATION_ID}
        user={{ ...profileEditorUser("unused"), profileDocumentId: null }}
      />,
    );
    try {
      expect(
        view.getByText(ORG_MANAGER_LABELS.profileDocumentUnavailable),
      ).toBeTruthy();
      expect(
        view.queryByText(ORG_MANAGER_LABELS.loadingProfileDocument),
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
