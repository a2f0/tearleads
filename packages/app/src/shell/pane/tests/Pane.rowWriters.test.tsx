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
  interact,
  waitForSinglePaneProvisioning,
} from "../../../../test/helpers/dual-pane/dualPaneCore";
import { openMiniApp } from "../../../../test/helpers/dual-pane/dualPaneMiniAppKit";
import {
  listProxiedApiRequests,
  MOCK_SERVER_RESET_TIMEOUT_MS,
  useTestApiAppHandlers,
} from "../../../../test/helpers/msw/server";
import {
  renderLifecyclePane,
  unmountLifecyclePane,
  waitForLifecycleConnection,
  waitForLifecycleQuiet,
} from "../../../../test/helpers/paneLifecycleTestUtils";
import {
  cleanupPaneTestEnvironment,
  createTestHostConfig,
  PANE_LONG_ASYNC_TEST_TIMEOUT_MS,
  waitForPaneRuntimeToSettle,
  waitForPersistedPaneLocalIdentity,
} from "../../../../test/helpers/paneTestUtils";
import { writersInAttribution } from "../../../../test/helpers/rowWriters";
import { createWasmPersistedPaneStorage } from "../../../../test/helpers/wasmPersistedPaneStorage";

const NOT_VERIFIED = ", writer not verified";
const WAIT_OPTIONS = { timeout: DUAL_PANE_TEST_TIMEOUT_MS };

// What a test leaves open, also when it fails.
const endings: Array<() => void> = [];
afterEach(() => {
  for (const end of endings.splice(0)) end();
});
afterEach(cleanupPaneTestEnvironment, MOCK_SERVER_RESET_TIMEOUT_MS);

/** Every text on the page that says the note, even if only for one commit. */
function watchForNote(): string[] {
  const seen: string[] = [];
  const note = (text: string | null) => {
    if (text?.includes(NOT_VERIFIED)) seen.push(text);
  };
  const observer = new MutationObserver((records) => {
    for (const { addedNodes, oldValue, target, type } of records) {
      if (type === "characterData") {
        note(oldValue);
        note(target.textContent);
      }
      for (const node of addedNodes) note(node.textContent);
    }
  });
  observer.observe(document.body, {
    characterData: true,
    characterDataOldValue: true,
    childList: true,
    subtree: true,
  });
  endings.push(() => observer.disconnect());
  return seen;
}

/**
 * A pane that starts again with what the last one stored, as a new tab does. It
 * edits every document as a peer that the server does not know.
 */
async function renderRestartedPane(): Promise<HTMLElement> {
  const localIdentityNamespace = `row-writers-${crypto.randomUUID()}`;
  const hostConfig = createTestHostConfig({
    autoProvisionIdentity: true,
    localIdentityNamespace,
  }).withOverrides(createWasmPersistedPaneStorage().hostOverrides());
  const first = renderLifecyclePane(hostConfig);
  await waitForSinglePaneProvisioning(first.pane);
  await waitForLifecycleConnection(first.sdk(), 1, first.engineClient);
  await waitForPersistedPaneLocalIdentity(localIdentityNamespace);
  await waitForLifecycleQuiet();
  await unmountLifecyclePane(first);
  const { pane } = renderLifecyclePane(hostConfig);
  await waitForSinglePaneProvisioning(pane);
  await waitForPaneRuntimeToSettle();
  return pane;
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

/** Adds the address "Home" to the own contact, and opens its attribution. */
async function addHome(contacts: HTMLElement) {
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
}

/** Leaves the own contact, and opens the attribution of "Home" again. */
async function comeBackToHome(contacts: HTMLElement) {
  await click(
    screen.getByRole("dialog", { name: "Home — attribution" }),
    "Close",
  );
  await click(contacts, "New Contact");
  await click(contacts, "You");
  const home = await within(contacts).findByRole(
    "group",
    { name: "Home" },
    WAIT_OPTIONS,
  );
  await click(home, "Details / attribution");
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

const isContentSync = (url: string) =>
  /\/documents\/[^/]+\/sync$/u.test(new URL(url).pathname);

const isAttributionRead = (url: string) =>
  new URL(url).pathname.endsWith("/attribution");

const attributionReads = () =>
  listProxiedApiRequests().filter(({ url }) => isAttributionRead(url)).length;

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
        isContentSync(url) ? upload?.promise : undefined,
      rewriteResponse: async ({ url }, response) => {
        if (!hidesSignatures || !isAttributionRead(url)) return response;
        const headers = new Headers(response.headers);
        headers.delete("content-length");
        return Response.json(
          { ...(await response.json()), segments: [] },
          { headers },
        );
      },
    });
    const contacts = await openMiniApp(await renderRestartedPane(), "Contacts");
    const notes = watchForNote();

    // The server has the contact, and does not get the address yet.
    await click(contacts, "You");
    upload = Promise.withResolvers<void>();
    endings.push(upload.resolve);
    await addHome(contacts);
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

    // One read for the open attribution, and one for each edit.
    expect(attributionReads()).toBe(3);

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

test(
  "an answer from before an upload does not doubt what was uploaded",
  async () => {
    let upload: PromiseWithResolvers<void> | null = null;
    const slowAnswer = Promise.withResolvers<void>();
    let reads = 0;
    useTestApiAppHandlers({
      holdRequest: ({ url }) =>
        isContentSync(url) ? upload?.promise : undefined,
      rewriteResponse: async ({ url }, response) => {
        if (isAttributionRead(url)) {
          reads += 1;
          if (reads === 1) await slowAnswer.promise;
        }
        return response;
      },
    });
    const contacts = await openMiniApp(await renderRestartedPane(), "Contacts");
    const notes = watchForNote();
    await click(contacts, "You");
    upload = Promise.withResolvers<void>();
    endings.push(upload.resolve, slowAnswer.resolve);
    await addHome(contacts);
    await waitFor(() => expect(reads).toBe(1), WAIT_OPTIONS);
    expect(shownWriters()).toEqual(["", ""]);
    upload.resolve();
    upload = null;
    // Once everything is sent, a reader who comes back is given a new answer.
    for (let visits = 0; visits < 30 && reads === 1; visits += 1) {
      await comeBackToHome(contacts);
      await act(() => Bun.sleep(100));
    }
    await waitFor(
      () => expect(shownWriters()).toEqual([" by you", " by you"]),
      WAIT_OPTIONS,
    );
    slowAnswer.resolve();
    await act(() => Bun.sleep(100));
    expect(shownWriters()).toEqual([" by you", " by you"]);
    expect(notes).toEqual([]);
  },
  PANE_LONG_ASYNC_TEST_TIMEOUT_MS,
);
