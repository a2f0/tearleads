import { afterEach, expect, spyOn, test } from "bun:test";
import type { EngineClient, Tearleads } from "@tearleads/client-sdk";
import { createOrganizationViaEngine } from "@tearleads/client-sdk/engine-workflows";
import { act, fireEvent, waitFor, within } from "@testing-library/react";
import invariant from "invariant";
import { useEffect, useLayoutEffect, useState } from "react";
import { registerAndWaitForUserId } from "../../../../test/helpers/identity/identityPaneTestUtils";
import {
  MOCK_SERVER_RESET_TIMEOUT_MS,
  useTestApiAppHandlers,
} from "../../../../test/helpers/msw/server";
import {
  cleanupPaneTestEnvironment,
  createTestHostConfig,
  generateIdentityAndWaitForDb,
  getExplorerContainerItem,
  openContacts,
  openExplorer,
  openNotes,
  PANE_LONG_ASYNC_TEST_TIMEOUT_MS,
} from "../../../../test/helpers/pane/paneTestUtils";
import { PaneWindowingTestProvider } from "../../../../test/helpers/pane/paneWindowingTestProvider";
import { renderEmptyDesktop } from "../../../../test/helpers/renderEmptyDesktop";
import { CONTACTS_LABELS } from "../../../mini-apps/contacts/labels";
import {
  saveSystemMonitorMode,
  systemMonitorModeStorageKey,
} from "../../../mini-apps/system-monitor/systemMonitorMode";
import { DeveloperModeProvider } from "../../../providers/developer-mode/DeveloperModeProvider";
import { useIdentityEngineClient } from "../../../providers/engine/useIdentityEngineClient";
import { useOptionalAppHostConfig } from "../../../providers/host/AppHostConfigProvider";
import { useTearleads } from "../../../providers/sdk/TearleadsProvider";
import { DualPaneProvider, PaneSideProvider } from "../dual-pane";
import { PaneProvider } from "../runtime/PaneProvider";
import { Pane } from "../shell/Pane";

afterEach(cleanupPaneTestEnvironment, MOCK_SERVER_RESET_TIMEOUT_MS);

function TearleadsProbe({
  onReady,
}: {
  readonly onReady: (
    tearleads: Tearleads,
    engineClient: EngineClient | null,
    apiBaseUrl: string | undefined,
  ) => void;
}) {
  const tearleads = useTearleads();
  const engineClient = useIdentityEngineClient();
  const apiBaseUrl = useOptionalAppHostConfig()?.apiBaseUrl;
  useEffect(
    () => onReady(tearleads, engineClient, apiBaseUrl),
    [apiBaseUrl, engineClient, onReady, tearleads],
  );
  return null;
}

test(
  "fresh Contacts uses the authenticated personal org before its index catches up",
  async () => {
    const allowLogin = Promise.withResolvers<void>();
    useTestApiAppHandlers({
      holdRequest: (request) => {
        if (
          request.method === "POST" &&
          new URL(request.url).pathname === "/auth/verify"
        ) {
          return allowLogin.promise;
        }
        return undefined;
      },
    });
    saveSystemMonitorMode(systemMonitorModeStorageKey("left"), "pinned");
    const tearleadsRef: { current: Tearleads | null } = { current: null };
    const engineClientRef: { current: EngineClient | null } = { current: null };
    const hostConfig = createTestHostConfig();
    const enableBootstrapRef: { current: (() => void) | null } = {
      current: null,
    };
    function DeferredBootstrapPane() {
      const [enabled, setEnabled] = useState(false);
      useLayoutEffect(() => {
        enableBootstrapRef.current = () => setEnabled(true);
        return () => {
          enableBootstrapRef.current = null;
        };
      }, []);
      return (
        <PaneProvider autoProvisionEnabled={enabled} hostConfig={hostConfig}>
          <TearleadsProbe
            onReady={(nextTearleads, nextEngineClient) => {
              tearleadsRef.current = nextTearleads;
              engineClientRef.current = nextEngineClient;
            }}
          />
          <Pane className="pane" />
        </PaneProvider>
      );
    }
    // Mirrors production composition: Layout mounts the developer-mode
    // provider above every Pane.
    const view = renderEmptyDesktop(
      <PaneWindowingTestProvider>
        <DeveloperModeProvider>
          <DualPaneProvider>
            <PaneSideProvider side="left">
              <DeferredBootstrapPane />
            </PaneSideProvider>
          </DualPaneProvider>
        </DeveloperModeProvider>
      </PaneWindowingTestProvider>,
    );

    await waitFor(() => expect(tearleadsRef.current).not.toBeNull());
    const tearleads = tearleadsRef.current;
    invariant(tearleads, "Tearleads runtime was not captured");
    const organizations = tearleads.organizations;
    organizations.listLocalOrganizations = async () => [];

    await generateIdentityAndWaitForDb(view);
    await waitFor(() => {
      if (engineClientRef.current)
        expect(engineClientRef.current).not.toBeNull();
    });
    const engineClient = engineClientRef.current;
    const originalDispatch = engineClient?.dispatch.bind(engineClient);
    const engineDispatchSpy =
      engineClient && originalDispatch
        ? spyOn(engineClient, "dispatch").mockImplementation(
            async (command) => {
              if (command.method === "listLocalOrganizations") {
                return { kind: "localOrganizations", organizations: [] };
              }
              return originalDispatch(command);
            },
          )
        : null;
    const originalLogin = tearleads.session.login.bind(tearleads.session);
    const login = spyOn(tearleads.session, "login").mockImplementation(
      async (challenge) => {
        await allowLogin.promise;
        return originalLogin(challenge);
      },
    );
    try {
      await registerAndWaitForUserId(view);
      // Registration exposes the user ID before login completes. Mount
      // Contacts during that gap to exercise its authentication transition.
      const contactsWindow = await openContacts(view);
      expect(tearleads.session.isAuthenticated).toBe(false);
      expect(
        within(contactsWindow).getByText(CONTACTS_LABELS.loadingDescription),
      ).toBeTruthy();
      allowLogin.resolve();
      const triggerBootstrap = enableBootstrapRef.current;
      invariant(triggerBootstrap, "Deferred bootstrap toggle was not mounted");
      act(() => {
        triggerBootstrap();
      });

      await waitFor(
        () => {
          expect(tearleads.session.isAuthenticated).toBe(true);
          expect(
            within(contactsWindow).queryByText(CONTACTS_LABELS.loadingState),
          ).toBeNull();
          expect(
            within(contactsWindow).queryByText(
              CONTACTS_LABELS.loadingDescription,
            ),
          ).toBeNull();
          expect(
            within(contactsWindow).getByRole("button", { name: "You" }),
          ).toBeTruthy();
        },
        { timeout: 10_000 },
      );
    } finally {
      allowLogin.resolve();
      login.mockRestore();
      engineDispatchSpy?.mockRestore();
    }
  },
  PANE_LONG_ASYNC_TEST_TIMEOUT_MS,
);

test(
  "Contacts stays personal and Notes loads after another org becomes active",
  async () => {
    useTestApiAppHandlers();
    saveSystemMonitorMode(systemMonitorModeStorageKey("left"), "pinned");
    const tearleadsRef: { current: Tearleads | null } = { current: null };
    const engineClientRef: { current: EngineClient | null } = { current: null };
    const apiBaseUrlRef: { current: string | undefined } = {
      current: undefined,
    };
    const view = renderEmptyDesktop(
      <PaneWindowingTestProvider>
        <DeveloperModeProvider>
          <DualPaneProvider>
            <PaneSideProvider side="left">
              <PaneProvider
                autoProvisionEnabled
                hostConfig={createTestHostConfig()}
              >
                <TearleadsProbe
                  onReady={(
                    nextTearleads,
                    nextEngineClient,
                    nextApiBaseUrl,
                  ) => {
                    tearleadsRef.current = nextTearleads;
                    engineClientRef.current = nextEngineClient;
                    apiBaseUrlRef.current = nextApiBaseUrl;
                  }}
                />
                <Pane className="pane" />
              </PaneProvider>
            </PaneSideProvider>
          </DualPaneProvider>
        </DeveloperModeProvider>
      </PaneWindowingTestProvider>,
    );

    await waitFor(() => expect(tearleadsRef.current).not.toBeNull());
    const tearleads = tearleadsRef.current;
    invariant(tearleads, "Tearleads runtime was not captured");

    await generateIdentityAndWaitForDb(view);
    await registerAndWaitForUserId(view);

    const explorerWindow = await openExplorer(view);
    await waitFor(
      () => {
        expect(
          getExplorerContainerItem(explorerWindow, "Contacts"),
        ).toBeTruthy();
      },
      { timeout: 10_000 },
    );
    act(() => {
      fireEvent.click(getExplorerContainerItem(explorerWindow, "Contacts"));
    });
    await waitFor(
      () => {
        const contactsTable = within(explorerWindow).getByRole("table", {
          name: "Items in Contacts",
        });
        expect(
          within(contactsTable).getByRole("button", { name: "You" }),
        ).toBeTruthy();
      },
      { timeout: 10_000 },
    );

    const personalOrganizationId = tearleads.session.defaultOrganizationId;
    invariant(personalOrganizationId, "Personal organization was not set");
    const engineClient = engineClientRef.current;
    let personalTrashId: string | null = null;
    if (engineClient) {
      await waitFor(
        async () => {
          const res = await engineClient.dispatch({ method: "listContainers" });
          invariant(res.kind === "containers", "Expected container listing.");
          const personalRoot = res.containers.find(
            (node) =>
              node.organizationId === personalOrganizationId &&
              node.parentId === null &&
              node.systemSlot === null,
          );
          const personalTrash = res.containers.find(
            (node) =>
              node.organizationId === personalOrganizationId &&
              (node.displayName === "Trash" ||
                node.icon === "theme:trash" ||
                node.icon === "trash") &&
              node.parentId === personalRoot?.id,
          );
          expect(personalTrash).toBeTruthy();
          personalTrashId = personalTrash?.id ?? null;
        },
        { timeout: 10_000 },
      );
    } else {
      const containerTree = tearleads.containerContents.openTree({
        logLabel: "Contacts custom-org regression",
      });
      await waitFor(() => {
        const nodes = containerTree.getSnapshot().nodes;
        const personalRoot = nodes.find(
          (node) =>
            node.organizationId === personalOrganizationId &&
            node.parentId === null,
        );
        const personalTrash = nodes.find(
          (node) =>
            node.organizationId === personalOrganizationId &&
            node.name === "Trash" &&
            node.parentId === personalRoot?.id,
        );
        expect(personalTrash).toBeTruthy();
        personalTrashId = personalTrash?.id ?? null;
      });
    }
    invariant(personalTrashId, "Personal Trash was not provisioned");

    const additionalOrganization = await act(() =>
      engineClient
        ? createOrganizationViaEngine(
            engineClient,
            tearleads,
            apiBaseUrlRef.current,
            { organizationProfileName: "Custom Org" },
          )
        : tearleads.session.createOrganization({
            organizationProfileName: "Custom Org",
          }),
    );
    invariant(
      additionalOrganization,
      "Additional organization was not created",
    );
    act(() => {
      tearleads.session.setContext({
        containerId: additionalOrganization.containerId,
        organizationId: additionalOrganization.organizationId,
      });
    });

    const notesWindow = await openNotes(view);
    expect(
      within(notesWindow).getByRole("textbox", { name: /Notes editor/ }),
    ).toBeTruthy();

    const contactsWindow = await openContacts(view);
    await waitFor(
      () => {
        expect(
          within(contactsWindow).queryByText(CONTACTS_LABELS.loadingState),
        ).toBeNull();
        expect(
          within(contactsWindow).getByRole("button", { name: "You" }),
        ).toBeTruthy();
      },
      { timeout: 5_000 },
    );

    fireEvent.click(
      within(contactsWindow).getByRole("menuitem", { name: "File" }),
    );
    const newContactMenuItem = await within(contactsWindow).findByRole(
      "menuitem",
      { name: CONTACTS_LABELS.newContactAction },
    );
    invariant(
      newContactMenuItem instanceof HTMLButtonElement,
      "New Contact menu item was not a button",
    );
    expect(newContactMenuItem.disabled).toBe(false);
    fireEvent.click(newContactMenuItem);

    fireEvent.change(
      await within(contactsWindow).findByLabelText(
        CONTACTS_LABELS.firstNameField,
      ),
      { target: { value: "Ada" } },
    );
    fireEvent.change(
      within(contactsWindow).getByLabelText(CONTACTS_LABELS.lastNameField),
      { target: { value: "Lovelace" } },
    );
    const createContactButton = within(contactsWindow).getByRole("button", {
      name: CONTACTS_LABELS.createContactAction,
    });
    invariant(
      createContactButton instanceof HTMLButtonElement,
      "Create Contact action was not a button",
    );
    await waitFor(() => expect(createContactButton.disabled).toBe(false));
    fireEvent.click(createContactButton);

    const createdContactButton = await within(contactsWindow).findByRole(
      "button",
      { name: "Ada Lovelace" },
    );
    let createdContactId: string | null = null;
    await waitFor(async () => {
      if (engineClient) {
        const contacts = await engineClient.dispatch({
          method: "listAllDocuments",
          options: { documentKind: "contact" },
        });
        invariant(contacts.kind === "allDocuments", "Expected contacts list.");
        createdContactId =
          contacts.result.documents.find(
            (contact) => contact.title === "Ada Lovelace",
          )?.localId ?? null;
      } else {
        const contacts = await tearleads.documents.list({
          documentKind: "contact",
        });
        createdContactId =
          contacts?.rows.find((contact) => contact.title === "Ada Lovelace")
            ?.id ?? null;
      }
      expect(createdContactId).not.toBeNull();
    });
    invariant(createdContactId, "Created contact was not persisted");
    const persistedContactId = createdContactId;

    fireEvent.contextMenu(createdContactButton, {
      clientX: 200,
      clientY: 200,
    });
    const contextMenu = await waitFor(() => {
      const menu = view.baseElement.querySelector<HTMLElement>(".menu");
      invariant(menu, "Contacts context menu was not rendered");
      return menu;
    });
    fireEvent.click(
      within(contextMenu).getByRole("button", {
        name: CONTACTS_LABELS.removeContactAction,
      }),
    );

    await waitFor(
      async () => {
        if (engineClient) {
          const movedRes = await engineClient.dispatch({
            localId: persistedContactId,
            method: "loadDocumentSummary",
          });
          invariant(
            movedRes.kind === "documentSummary",
            "Expected moved contact summary.",
          );
          expect(movedRes.document?.containerId).toBe(personalTrashId);
        } else {
          const movedContact = await tearleads.containerContents
            .documentQueries()
            .loadDocumentSummary(persistedContactId);
          expect(movedContact?.containerId).toBe(personalTrashId);
        }
      },
      { timeout: 10_000 },
    );
    await waitFor(
      () => {
        expect(
          within(contactsWindow).queryByRole("button", {
            name: "Ada Lovelace",
          }),
        ).toBeNull();
      },
      { timeout: 10_000 },
    );
  },
  PANE_LONG_ASYNC_TEST_TIMEOUT_MS,
);
