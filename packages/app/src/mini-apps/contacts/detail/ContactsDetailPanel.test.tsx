import { afterEach, expect, test } from "bun:test";
import {
  useWindowBackActionValue,
  useWindowTitleBarActions,
  WindowMenuProvider,
} from "@tearleads/windowing";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { createHostConfigForTest } from "../../../../test/helpers/testHostConfig";
import type { ContactEntry } from "../../../document-types/contact/contactDocumentModel";
import { AppHostConfigProvider } from "../../../providers/host/AppHostConfigProvider";
import { getSelfContactLocalId } from "../../../stores/contacts/selfContact";
import { CONTACTS_LABELS } from "../labels";
import type { ContactsRoute } from "../routes";
import { ContactsDetailPanel } from "./ContactsDetailPanel";

const hostConfig = createHostConfigForTest({
  apiBaseUrl: "http://api.example.test",
  wsUrl: "ws://api.example.test/events",
});

afterEach(cleanup);

const contactEntry: ContactEntry = {
  encapsulationPublicKey: "public-key",
  firstName: "Ada",
  id: "ada",
  isSelf: false,
  lastName: "Lovelace",
  nickname: "Countess",
  userId: "ada-user",
};

const homeAddress = {
  id: "home-address",
  fields: {
    recordType: "postalAddress",
    label: "Home",
    street: "12 King Street",
  },
  createdAt: "",
  createdBy: "",
  createdByPeer: null,
  updatedAt: "",
  updatedBy: "",
  updatedByPeer: null,
  fieldEditors: {},
};

function createContactsDetailPanelProps(
  props: Partial<Parameters<typeof ContactsDetailPanel>[0]> & {
    route?: ContactsRoute | undefined;
  } = {},
): Parameters<typeof ContactsDetailPanel>[0] {
  return {
    addressActions: {
      addContactAddress: async () => null,
      updateContactAddress: async () => undefined,
      removeContactAddress: async () => undefined,
    },
    getContactDocumentStore: () => null,
    canCreate: false,
    canImport: false,
    createDraftContact: async () => undefined,
    currentSigningFingerprint: null,
    currentUserId: "self-user",
    draftFirstName: "",
    draftLastName: "",
    draftNickname: "",
    draftUserId: "",
    entries: [],
    importDraftContact: async () => undefined,
    isAuthenticated: true,
    onAreaContextMenu: () => undefined,
    onBackToSelectionRoute: () => undefined,
    ready: true,
    route: "selection",
    selectedContactId: null,
    setDraftFirstName: () => undefined,
    setDraftLastName: () => undefined,
    setDraftNickname: () => undefined,
    setDraftUserId: () => undefined,
    updateContact: () => undefined,
    ...props,
  };
}

function renderContactsDetailPanel(
  props: Partial<Parameters<typeof ContactsDetailPanel>[0]> & {
    route?: ContactsRoute | undefined;
  } = {},
) {
  return render(
    <AppHostConfigProvider value={hostConfig}>
      <WindowMenuProvider>
        <RoutedChromeProbe />
        <ContactsDetailPanel {...createContactsDetailPanelProps(props)} />
      </WindowMenuProvider>
    </AppHostConfigProvider>,
  );
}

function RoutedChromeProbe() {
  const backAction = useWindowBackActionValue();
  const actions = useWindowTitleBarActions();

  return (
    <>
      {backAction ? (
        <button
          aria-label={backAction.label}
          disabled={backAction.disabled}
          type="button"
          onClick={backAction.onClick}
        />
      ) : null}
      <div aria-label="Toolbar" role="toolbar">
        {actions.map((action) => (
          <button
            aria-label={action.label}
            disabled={action.disabled}
            key={action.id}
            type="button"
            onClick={action.onClick}
          />
        ))}
      </div>
    </>
  );
}

test("contacts selection route omits create and import controls", () => {
  const view = renderContactsDetailPanel();

  expect(view.getByText("No contacts imported yet.")).toBeTruthy();
  expect(view.queryByLabelText("Identity link")).toBeNull();
  expect(view.queryByRole("button", { name: "Create" })).toBeNull();
});

test("contacts new-contact route submits the contact draft", () => {
  let createCount = 0;
  const view = renderContactsDetailPanel({
    canCreate: true,
    createDraftContact: async () => {
      createCount += 1;
    },
    draftNickname: "Ada",
    route: "new-contact",
  });

  expect(view.getByText("New Contact")).toBeTruthy();
  fireEvent.click(view.getByRole("button", { name: "Create" }));

  expect(createCount).toBe(1);
});

test("contacts selected detail fields update when contact entries change", () => {
  const view = renderContactsDetailPanel({
    entries: [contactEntry],
    selectedContactId: contactEntry.id,
  });

  fireEvent.click(view.getByRole("button", { name: "Edit" }));

  expect((view.getByLabelText("Nickname") as HTMLInputElement).value).toBe(
    "Countess",
  );

  view.rerender(
    <AppHostConfigProvider value={hostConfig}>
      <WindowMenuProvider>
        <RoutedChromeProbe />
        <ContactsDetailPanel
          {...createContactsDetailPanelProps({
            entries: [{ ...contactEntry, nickname: "Ada" }],
            selectedContactId: contactEntry.id,
          })}
        />
      </WindowMenuProvider>
    </AppHostConfigProvider>,
  );

  expect((view.getByLabelText("Nickname") as HTMLInputElement).value).toBe(
    "Ada",
  );
});

test("contacts selected detail opens read-only before entering edit mode", () => {
  const view = renderContactsDetailPanel({
    entries: [contactEntry],
    selectedContactId: contactEntry.id,
  });

  // The display name heads the card; the nickname row repeats it as a field.
  expect(view.getByRole("heading", { name: "Countess" })).toBeTruthy();
  expect(view.getByText("Nickname")).toBeTruthy();
  expect(view.queryByLabelText("Nickname")).toBeNull();

  fireEvent.click(view.getByRole("button", { name: "Edit" }));

  expect((view.getByLabelText("Nickname") as HTMLInputElement).value).toBe(
    "Countess",
  );
  expect(view.getByRole("button", { name: "Done" })).toBeTruthy();
});

test.each(["currentUserId", "currentSigningFingerprint"] as const)(
  "contact address drafts reset when %s changes",
  (scopeField) => {
    const props = createContactsDetailPanelProps({
      entries: [{ ...contactEntry, rows: [] }],
      selectedContactId: contactEntry.id,
    });
    function panel(value: typeof props) {
      return (
        <AppHostConfigProvider value={hostConfig}>
          <WindowMenuProvider>
            <RoutedChromeProbe />
            <ContactsDetailPanel {...value} />
          </WindowMenuProvider>
        </AppHostConfigProvider>
      );
    }
    const view = render(panel(props));
    fireEvent.click(view.getByRole("button", { name: "Edit" }));
    fireEvent.click(view.getByRole("button", { name: "Add address" }));
    fireEvent.change(view.getByLabelText("Street address"), {
      target: { value: "Private unsaved draft" },
    });
    view.rerender(panel({ ...props, [scopeField]: "replacement-identity" }));
    expect(view.queryByRole("form", { name: "Address editor" })).toBeNull();
  },
);

test("contacts selected detail edits from the toolbar", async () => {
  const view = renderContactsDetailPanel({
    entries: [contactEntry],
    selectedContactId: contactEntry.id,
  });

  await waitFor(() => {
    expect(
      view.getByRole("button", { name: CONTACTS_LABELS.editAction }),
    ).toBeTruthy();
  });
  expect(view.container.querySelector(".mini-app-actions")).toBeNull();

  fireEvent.click(
    view.getByRole("button", { name: CONTACTS_LABELS.editAction }),
  );

  expect((view.getByLabelText("Nickname") as HTMLInputElement).value).toBe(
    "Countess",
  );
  expect(
    view.getByRole("button", { name: CONTACTS_LABELS.doneAction }),
  ).toBeTruthy();
});

test("contacts new-contact route moves back and create to chrome", async () => {
  let backCount = 0;
  let createCount = 0;
  const view = renderContactsDetailPanel({
    canCreate: true,
    createDraftContact: async () => {
      createCount += 1;
    },
    draftNickname: "Ada",
    onBackToSelectionRoute: () => {
      backCount += 1;
    },
    route: "new-contact",
  });

  await waitFor(() => {
    expect(
      view.getByRole("button", { name: CONTACTS_LABELS.backToContactsAction }),
    ).toBeTruthy();
    expect(
      view.getByRole("button", { name: CONTACTS_LABELS.createContactAction }),
    ).toBeTruthy();
  });
  expect(view.container.querySelector(".mini-app-actions")).toBeNull();

  fireEvent.click(
    view.getByRole("button", { name: CONTACTS_LABELS.backToContactsAction }),
  );
  fireEvent.click(
    view.getByRole("button", { name: CONTACTS_LABELS.createContactAction }),
  );

  expect(backCount).toBe(1);
  expect(createCount).toBe(1);
});

test("contacts detail names an unnamed self contact You, like its sidebar row", () => {
  // Identified through its signing-fingerprint local ID (isSelf would also
  // render the runtime-backed "Copy identity link" button).
  const unnamed = {
    ...contactEntry,
    firstName: "",
    lastName: "",
    nickname: "",
  };
  const selfId = getSelfContactLocalId("self-fingerprint");
  const view = renderContactsDetailPanel({
    currentSigningFingerprint: "self-fingerprint",
    entries: [{ ...unnamed, id: selfId, rows: [homeAddress] }],
    selectedContactId: selfId,
  });
  expect(view.getByRole("heading", { name: "You" })).toBeTruthy();
  fireEvent.click(view.getByRole("button", { name: "Details / attribution" }));
  view.getByRole("region", { name: "You: Home — attribution" });

  view.rerender(
    <AppHostConfigProvider value={hostConfig}>
      <WindowMenuProvider>
        <ContactsDetailPanel
          {...createContactsDetailPanelProps({
            entries: [{ ...unnamed, id: "peer", userId: "peer-user" }],
            selectedContactId: "peer",
          })}
        />
      </WindowMenuProvider>
    </AppHostConfigProvider>,
  );
  expect(view.getByRole("heading", { name: "Untitled contact" })).toBeTruthy();
});

test("contacts detail hides the user ID and public key in read and edit mode", async () => {
  const view = renderContactsDetailPanel({
    entries: [contactEntry],
    selectedContactId: contactEntry.id,
  });

  const assertHidden = () => {
    expect(view.queryByText("ada-user")).toBeNull();
    expect(view.queryByText("public-key")).toBeNull();
    expect(view.queryByText("Tearleads user ID")).toBeNull();
    expect(view.queryByLabelText("Tearleads user ID")).toBeNull();
    expect(view.queryByLabelText("Public key")).toBeNull();
    expect(view.queryByRole("button", { name: "Copy user ID" })).toBeNull();
  };
  expect(view.getByText("Lovelace")).toBeTruthy();
  assertHidden();

  fireEvent.click(
    await view.findByRole("button", { name: CONTACTS_LABELS.editAction }),
  );
  expect(
    await view.findByLabelText(CONTACTS_LABELS.nicknameField),
  ).toBeTruthy();
  assertHidden();
});

test("contacts new-contact back action does not submit the draft form", () => {
  let backCount = 0;
  let createCount = 0;
  const view = renderContactsDetailPanel({
    canCreate: true,
    createDraftContact: async () => {
      createCount += 1;
    },
    draftNickname: "Ada",
    onBackToSelectionRoute: () => {
      backCount += 1;
    },
    route: "new-contact",
  });

  fireEvent.click(view.getByRole("button", { name: "Back to Contacts" }));

  expect(backCount).toBe(1);
  expect(createCount).toBe(0);
});

test("contacts import-contact route keeps import auth feedback scoped to import", () => {
  const view = renderContactsDetailPanel({
    isAuthenticated: false,
    route: "import-contact",
  });

  expect(view.getByText("Add by Identity Link")).toBeTruthy();
  expect(
    view.getByText("Sign in to verify this identity link and add the contact."),
  ).toBeTruthy();
  expect(
    (view.getByRole("button", { name: "Verify and Add" }) as HTMLButtonElement)
      .disabled,
  ).toBe(true);
});

test("contacts import-contact back action does not submit the import form", () => {
  let backCount = 0;
  let importCount = 0;
  const view = renderContactsDetailPanel({
    canImport: true,
    draftUserId: "peer-user-1",
    importDraftContact: async () => {
      importCount += 1;
    },
    onBackToSelectionRoute: () => {
      backCount += 1;
    },
    route: "import-contact",
  });

  fireEvent.click(view.getByRole("button", { name: "Back to Contacts" }));

  expect(backCount).toBe(1);
  expect(importCount).toBe(0);
});

test("contacts detail opens the area context menu from selection whitespace", () => {
  let areaContextMenuCount = 0;
  const view = renderContactsDetailPanel({
    onAreaContextMenu: (event) => {
      event.preventDefault();
      areaContextMenuCount += 1;
    },
  });

  const defaultAllowed = fireEvent.contextMenu(
    view.getByText("No contacts imported yet."),
  );

  expect(defaultAllowed).toBe(false);
  expect(areaContextMenuCount).toBe(1);
});

test("contacts detail opens the area context menu from selected panel whitespace", () => {
  let areaContextMenuCount = 0;
  const view = renderContactsDetailPanel({
    entries: [contactEntry],
    onAreaContextMenu: () => {
      areaContextMenuCount += 1;
    },
    selectedContactId: contactEntry.id,
  });
  const panel = view.container.querySelector(".mini-app-panel");
  if (!panel) {
    throw new Error("Expected selected contacts panel.");
  }

  fireEvent.contextMenu(panel);

  expect(areaContextMenuCount).toBe(1);
});

test("contacts detail displays postal addresses from the selected document rows", () => {
  const selected = { ...contactEntry, rows: [homeAddress] };
  const view = renderContactsDetailPanel({
    entries: [selected],
    selectedContactId: selected.id,
  });

  expect(view.getByText("12 King Street")).toBeTruthy();
  expect(view.getByText("Home")).toBeTruthy();
});

test("contacts detail displays and edits contact birthday", () => {
  const updates: Array<
    Parameters<Parameters<typeof ContactsDetailPanel>[0]["updateContact"]>
  > = [];
  const view = renderContactsDetailPanel({
    entries: [{ ...contactEntry, birthday: "1815-12-10" }],
    selectedContactId: contactEntry.id,
    updateContact: (id, fields) => {
      updates.push([id, fields]);
    },
  });

  expect(view.getByText("Birthday")).toBeTruthy();
  expect(view.getByText("1815-12-10")).toBeTruthy();

  fireEvent.click(view.getByRole("button", { name: "Edit" }));
  const birthdayInput = view.getByLabelText("Birthday");
  fireEvent.change(birthdayInput, {
    target: { value: "1815-12-11" },
  });
  fireEvent.blur(birthdayInput);

  expect(updates).toEqual([[contactEntry.id, { birthday: "1815-12-11" }]]);
});

test("contacts detail does not open the area context menu from contact rows", () => {
  let areaContextMenuCount = 0;
  const view = renderContactsDetailPanel({
    entries: [contactEntry],
    onAreaContextMenu: () => {
      areaContextMenuCount += 1;
    },
    selectedContactId: contactEntry.id,
  });

  fireEvent.contextMenu(view.getByText("Nickname"));

  expect(areaContextMenuCount).toBe(0);
});
