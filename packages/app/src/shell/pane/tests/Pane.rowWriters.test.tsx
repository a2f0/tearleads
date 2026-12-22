import { afterEach, expect, test } from "bun:test";
import {
  act,
  fireEvent,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import {
  DUAL_PANE_TEST_TIMEOUT_MS,
  getPaneRoot,
  interact,
  renderSinglePane,
  waitForSinglePaneProvisioning,
} from "../../../../test/helpers/dual-pane/dualPaneCore";
import {
  createMiniAppContact,
  openMiniApp,
} from "../../../../test/helpers/dual-pane/dualPaneMiniAppKit";
import {
  listProxiedApiRequests,
  MOCK_SERVER_RESET_TIMEOUT_MS,
  useTestApiAppHandlers,
} from "../../../../test/helpers/msw/server";
import {
  cleanupPaneTestEnvironment,
  PANE_LONG_ASYNC_TEST_TIMEOUT_MS,
  waitForPaneRuntimeToSettle,
} from "../../../../test/helpers/paneTestUtils";
import { writersInAttribution } from "../../../../test/helpers/rowWriters";

const NOT_VERIFIED = ", writer not verified";
const WAIT_OPTIONS = { timeout: DUAL_PANE_TEST_TIMEOUT_MS };

afterEach(cleanupPaneTestEnvironment, MOCK_SERVER_RESET_TIMEOUT_MS);

/** Every text on the page that says the note, even if only for one commit. */
function watchForNote(): string[] {
  const seen: string[] = [];
  const note = (text: string | null) => {
    if (text?.includes(NOT_VERIFIED)) seen.push(text);
  };
  new MutationObserver((records) => {
    for (const { addedNodes, oldValue, target, type } of records) {
      if (type === "characterData") {
        note(oldValue);
        note(target.textContent);
      }
      for (const node of addedNodes) note(node.textContent);
    }
  }).observe(document.body, {
    characterData: true,
    characterDataOldValue: true,
    childList: true,
    subtree: true,
  });
  return seen;
}

async function click(scope: HTMLElement, name: string) {
  const button = await within(scope).findByRole(
    "button",
    { name },
    WAIT_OPTIONS,
  );
  await interact(() => fireEvent.click(button));
}

async function fillInAddress(
  contacts: HTMLElement,
  fields: Readonly<Record<string, string>>,
) {
  const form = await within(contacts).findByRole("form", {
    name: "Address editor",
  });
  await interact(() => {
    for (const [name, value] of Object.entries(fields)) {
      fireEvent.change(within(form).getByLabelText(name), {
        target: { value },
      });
    }
  });
  await click(form, "Save address");
}

/** Changes the street of the address, and leaves its attribution open. */
async function moveHome(contacts: HTMLElement, street: string) {
  await click(
    screen.getByRole("dialog", { name: "Home — attribution" }),
    "Close",
  );
  const home = within(contacts).getByRole("group", { name: "Home" });
  await click(home, "Edit address");
  await fillInAddress(contacts, { "Street address": street });
  await within(home).findByText(street, undefined, WAIT_OPTIONS);
  await click(home, "Details / attribution");
}

const attributionReads = () =>
  listProxiedApiRequests().filter(({ url }) => url.endsWith("/attribution"))
    .length;

const shownWriters = () =>
  writersInAttribution(
    screen.getByRole("dialog", { name: "Home — attribution" }),
  );

test(
  "an address says who wrote it once it is sent, and never doubts it meanwhile",
  async () => {
    let upload: PromiseWithResolvers<void> | null = null;
    let hidesSignatures = false;
    useTestApiAppHandlers({
      holdRequest: ({ url }) =>
        /\/documents\/[^/]+\/sync$/u.test(new URL(url).pathname)
          ? upload?.promise
          : undefined,
      rewriteResponse: async ({ url }, response) =>
        hidesSignatures && new URL(url).pathname.endsWith("/attribution")
          ? Response.json({ ...(await response.json()), segments: [] })
          : response,
    });
    const pane = getPaneRoot(renderSinglePane(), "left");
    await waitForSinglePaneProvisioning(pane);
    const contacts = await openMiniApp(pane, "Contacts");
    await createMiniAppContact(contacts, "Ada");
    await waitForPaneRuntimeToSettle();
    const notes = watchForNote();

    // Opened again, the contact is edited as a peer that the server does not
    // know. The server has the contact, and does not get the address yet.
    await click(contacts, "You");
    await click(contacts, "Ada");
    upload = Promise.withResolvers<void>();
    await click(contacts, "Edit");
    await click(contacts, "Add address");
    await fillInAddress(contacts, {
      Label: "Home",
      "Street address": "12 King Street",
    });
    const home = await within(contacts).findByRole(
      "group",
      { name: "Home" },
      WAIT_OPTIONS,
    );
    await click(home, "Details / attribution");
    await waitFor(() => expect(attributionReads()).toBe(1), WAIT_OPTIONS);
    await act(() => Bun.sleep(100));
    expect(shownWriters()).toEqual(["", ""]);
    upload.resolve();
    upload = null;
    await waitFor(
      () => expect(shownWriters()).toEqual([" by you", " by you"]),
      WAIT_OPTIONS,
    );

    await moveHome(contacts, "99 Queen Street");
    await waitForPaneRuntimeToSettle();
    expect(shownWriters()).toEqual([" by you", " by you"]);
    expect(notes).toEqual([]);

    // The watch works: the server now denies that it has any signature.
    hidesSignatures = true;
    await moveHome(contacts, "7 Lake Road");
    await waitFor(
      () => expect(shownWriters()).toEqual([NOT_VERIFIED, NOT_VERIFIED]),
      WAIT_OPTIONS,
    );
    expect(notes).not.toEqual([]);
  },
  PANE_LONG_ASYNC_TEST_TIMEOUT_MS,
);
