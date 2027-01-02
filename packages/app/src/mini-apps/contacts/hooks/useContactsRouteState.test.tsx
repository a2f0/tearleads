import { expect, test } from "bun:test";
import { WindowStateProvider } from "@tearleads/windowing";
import { fireEvent, render, waitFor } from "@testing-library/react";
import { useRef } from "react";
import { AppNavigationTestProvider } from "../../../../test/helpers/appNavigationTestProvider";
import { createMiniApps } from "../../../../test/helpers/miniAppBusFixtures";
import {
  openPageAt,
  recordHistory,
} from "../../../../test/helpers/pageAddress";
import { undoAfterEach } from "../../../../test/helpers/undoAfterEach";
import { useContactsRouteState } from "./useContactsRouteState";

const TEST_MINI_APPS = createMiniApps();

const restores = undoAfterEach();

function ContactsRouteStateHarness() {
  const routeState = useContactsRouteState(false);
  // Stands in for a create/import whose storage write is still in flight: the
  // callback is captured on the draft route and only invoked once the user has
  // routed elsewhere.
  const inFlightSave = useRef<((contactId: string) => void) | null>(null);

  return (
    <>
      <button type="button" onClick={routeState.openNewContactRoute}>
        New Contact
      </button>
      <button
        type="button"
        onClick={() => {
          inFlightSave.current = routeState.selectCreatedContactRoute;
        }}
      >
        Begin Save
      </button>
      <button type="button" onClick={() => inFlightSave.current?.("ada")}>
        Finish Save
      </button>
      <button type="button" onClick={routeState.openImportContactRoute}>
        Import Contact
      </button>
      <button
        type="button"
        onClick={() => routeState.selectCreatedContactRoute("ada")}
      >
        Save Draft
      </button>
      <button
        type="button"
        onClick={() => routeState.selectContactRoute("hopper")}
      >
        Select Hopper
      </button>
      <div data-testid="route">{routeState.route}</div>
      <div data-testid="selected-contact-id">
        {routeState.selectedContactId ?? ""}
      </div>
    </>
  );
}

/** Opens Contacts at its list, recording where its routes go from there. */
function openContacts() {
  openPageAt("/app/contacts");
  const view = render(
    <WindowStateProvider>
      <AppNavigationTestProvider
        mode="routed"
        launcher={{ apps: TEST_MINI_APPS }}
      >
        <ContactsRouteStateHarness />
      </AppNavigationTestProvider>
    </WindowStateProvider>,
  );
  const press = (name: string) =>
    fireEvent.click(view.getByRole("button", { name }));
  return {
    history: recordHistory(restores),
    press,
    /** Presses a button and waits for the route it opens. */
    pressForRoute: async (name: string, route: string) => {
      press(name);
      await waitFor(() => {
        expect(view.getByTestId("route").textContent).toBe(route);
      });
    },
    /** Presses a button and waits for the contact it selects. */
    pressForContact: async (name: string, contactId: string) => {
      press(name);
      await waitFor(() => {
        expect(view.getByTestId("route").textContent).toBe("selection");
        expect(view.getByTestId("selected-contact-id").textContent).toBe(
          contactId,
        );
      });
    },
  };
}

for (const [name, draft, route, path] of [
  ["saving a new contact", "New Contact", "new-contact", "/app/contacts/new"],
  [
    "importing a contact",
    "Import Contact",
    "import-contact",
    "/app/contacts/import",
  ],
] as const) {
  test(`${name} replaces its blank draft route`, async () => {
    const { history, pressForContact, pressForRoute } = openContacts();

    await pressForRoute(draft, route);
    expect(window.location.pathname).toBe(path);
    await pressForContact("Save Draft", "ada");

    // The draft form was swapped out, not stacked on: only opening it pushed.
    expect(history.pushedUrls).toEqual([path]);
    expect(history.replacedUrls.at(-1)).toBe("/app/contacts/contact/ada");
  });
}

test("a contact created from the selection route still pushes", async () => {
  const { history, pressForContact } = openContacts();

  // Message-driven imports (org-manager's "Import Into Contacts") land here
  // with no transient draft route to prune.
  await pressForContact("Save Draft", "ada");
  expect(history.pushedUrls).toEqual(["/app/contacts/contact/ada"]);
});

test("a save that lands after the draft is abandoned does not replace", async () => {
  const { history, press, pressForContact, pressForRoute } = openContacts();

  await pressForRoute("New Contact", "new-contact");
  press("Begin Save");
  // The user leaves the draft form while the write is still in flight.
  await pressForContact("Select Hopper", "hopper");
  await pressForContact("Finish Save", "ada");

  // The draft entry is no longer current, so the created contact must not
  // overwrite the entry the user moved to.
  expect(history.pushedUrls).toEqual([
    "/app/contacts/new",
    "/app/contacts/contact/hopper",
    "/app/contacts/contact/ada",
  ]);
});

test("a save that lands on the other draft route does not replace it", async () => {
  const { history, press, pressForContact, pressForRoute } = openContacts();

  await pressForRoute("New Contact", "new-contact");
  press("Begin Save");
  // Both draft actions stay reachable from the File menu, so the user can
  // open the import form while the create is still in flight.
  await pressForRoute("Import Contact", "import-contact");
  await pressForContact("Finish Save", "ada");

  // Only the new-contact entry that started the save was prunable, and it is
  // no longer current, so the import route the user opened survives.
  expect(history.pushedUrls).toEqual([
    "/app/contacts/new",
    "/app/contacts/import",
    "/app/contacts/contact/ada",
  ]);
});

test("selecting an existing contact from the list pushes", async () => {
  const { history, pressForContact } = openContacts();

  await pressForContact("Select Hopper", "hopper");
  expect(history.pushedUrls).toEqual(["/app/contacts/contact/hopper"]);
});
