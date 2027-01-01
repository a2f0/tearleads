import { afterEach, expect, test } from "bun:test";
import { fireEvent, waitFor, within } from "@testing-library/react";
import {
  MOCK_SERVER_RESET_TIMEOUT_MS,
  useTestApiAppHandlers,
} from "../../../../test/helpers/msw/server";
import {
  addContactAddress,
  createContactByFirstName,
  openExplorerContactsTable,
  renderRegisteredPinnedDesktopPane,
} from "../../../../test/helpers/pane/paneContactsTestKit";
import {
  cleanupPaneTestEnvironment,
  openContacts,
  PANE_LONG_ASYNC_TEST_TIMEOUT_MS,
} from "../../../../test/helpers/pane/paneTestUtils";

afterEach(cleanupPaneTestEnvironment, MOCK_SERVER_RESET_TIMEOUT_MS);

test(
  "contact address edits persist and appear in Contacts and Explorer",
  async () => {
    useTestApiAppHandlers();
    const view = await renderRegisteredPinnedDesktopPane();
    const contactsWindow = await openContacts(view);
    const contacts = within(contactsWindow);
    await createContactByFirstName(contactsWindow, "Address owner");
    fireEvent.click(await contacts.findByRole("button", { name: "You" }));
    fireEvent.click(
      await contacts.findByRole("button", {
        name: "Actions for Address owner",
      }),
    );
    const contactMenu = view.baseElement.querySelector<HTMLElement>(".menu");
    if (!contactMenu) throw new Error("Expected the Contacts row menu.");
    fireEvent.click(within(contactMenu).getByRole("button", { name: "Edit" }));
    await addContactAddress(contactsWindow, {
      label: "Home",
      postalCode: "00123",
      street: "12 King Street",
    });
    await addContactAddress(contactsWindow, {
      label: "Work",
      postalCode: "00123",
      street: "99 Queen Street",
    });
    fireEvent.click(contacts.getByRole("button", { name: "Done" }));

    const { explorer, explorerWindow, getTable } =
      await openExplorerContactsTable(view);
    fireEvent.contextMenu(
      await getTable().findByRole("button", { name: "Address owner" }),
    );
    const menu = view.baseElement.querySelector<HTMLElement>(".menu");
    if (!menu) throw new Error("Expected the Explorer row menu.");
    fireEvent.click(await within(menu).findByRole("button", { name: "Edit" }));
    await waitFor(() =>
      expect(explorerWindow.textContent).toContain("12 King Street"),
    );
    expect(explorer.getByText("99 Queen Street")).toBeTruthy();
    expect(explorer.getAllByText("00123")).toHaveLength(2);
    const home = within(await explorer.findByRole("group", { name: "Home" }));
    fireEvent.click(await home.findByRole("button", { name: "Edit address" }));
    const editor = within(
      await explorer.findByRole("form", { name: "Address editor" }),
    );
    fireEvent.change(editor.getByLabelText("City / locality"), {
      target: { value: "London" },
    });
    fireEvent.click(editor.getByRole("button", { name: "Save address" }));
    await contacts.findByText("London");
    expect(contacts.getByText("99 Queen Street")).toBeTruthy();
    fireEvent.click(
      within(explorer.getByRole("group", { name: "Work" })).getByRole(
        "button",
        { name: "Remove address" },
      ),
    );
    await waitFor(() =>
      expect(contacts.queryByText("99 Queen Street")).toBeNull(),
    );

    fireEvent.click(contacts.getByRole("button", { name: "Close window" }));
    const reopened = within(await openContacts(view));
    fireEvent.click(
      await reopened.findByRole("button", { name: "Address owner" }),
    );
    await reopened.findByText("12 King Street");
    expect(reopened.getByText("London")).toBeTruthy();
    expect(reopened.getByText("00123")).toBeTruthy();
    expect(reopened.queryByText("99 Queen Street")).toBeNull();
  },
  PANE_LONG_ASYNC_TEST_TIMEOUT_MS,
);
