import { afterEach, expect, test } from "bun:test";
import { rotateRuntimePeerSeed } from "@tearleads/client-sdk";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import {
  DUAL_PANE_TEST_TIMEOUT_MS,
  interact,
  waitForSinglePaneProvisioning,
} from "../../../../test/helpers/dual-pane/dualPaneCore";
import { openMiniApp } from "../../../../test/helpers/dual-pane/dualPaneMiniAppKit";
import { waitForPersonalBootstrap } from "../../../../test/helpers/identity/waitForPersonalBootstrap";
import {
  listProxiedApiRequests,
  MOCK_SERVER_RESET_TIMEOUT_MS,
  useTestApiAppHandlers,
} from "../../../../test/helpers/msw/server";
import {
  renderLifecyclePane,
  unmountLifecyclePane,
  waitForLifecycleConnection,
  waitForLifecycleSettled,
} from "../../../../test/helpers/pane/paneLifecycleTestUtils";
import {
  cleanupPaneTestEnvironment,
  createTestHostConfig,
  PANE_LONG_ASYNC_TEST_TIMEOUT_MS,
  waitForPaneRuntimeToSettle,
  waitForPersistedPaneLocalIdentity,
} from "../../../../test/helpers/pane/paneTestUtils";
import { writersInAttribution } from "../../../../test/helpers/rowWriters";
import { peerSeedScopeForNamespace } from "../../../providers/engine/runtime/appRuntimeEngineEffects";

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
  });
  const first = renderLifecyclePane(hostConfig);
  await waitForSinglePaneProvisioning(first.pane);
  await waitForLifecycleConnection(first.sdk(), 1, first.engineClient);
  await waitForPersistedPaneLocalIdentity(localIdentityNamespace);
  await waitForPersonalBootstrap();
  await waitForLifecycleSettled();
  await unmountLifecyclePane(first);
  // A real new tab starts with a fresh peer seed. Rotate explicitly so GC
  // timing on `first`'s WeakRef peerSeedOwner cannot make the restarted pane
  // reuse the peer the server already knows.
  rotateRuntimePeerSeed(
    peerSeedScopeForNamespace(`${localIdentityNamespace}.left`),
  );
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

/** Changes the street of the address, and leaves its attribution open. */
async function moveHome(contacts: HTMLElement, street: string) {
  await click(contacts, "Back");
  const home = within(contacts).getByRole("group", { name: "Home" });
  await click(home, "Edit address");
  await fillInAddress(contacts, { "Street address": street });
  await within(home).findByText(street, undefined, WAIT_OPTIONS);
  await click(home, "Details / attribution");
}

const isContentSync = (url: string) =>
  /\/documents\/[^/]+\/sync$/u.test(new URL(url).pathname);

const isAttributionRead = (url: string) =>
  new URL(url).pathname.includes("/attribution");

const attributionReads = () =>
  listProxiedApiRequests().filter(({ url }) => isAttributionRead(url)).length;

const shownWriters = () =>
  writersInAttribution(
    screen.getByRole("region", { name: "You: Home — attribution" }),
  );

test(
  "an address names its local writer immediately before upload, settles after push-ack, and makes zero HTTP attribution calls",
  async () => {
    let upload: PromiseWithResolvers<void> | null = null;
    useTestApiAppHandlers({
      holdRequest: ({ url }) =>
        isContentSync(url) ? upload?.promise : undefined,
    });
    const contacts = await openMiniApp(await renderRestartedPane(), "Contacts");
    const notes = watchForNote();

    // The server has the contact, and does not get the address yet. Rust's
    // local_uncommitted overlay credits the signed-in user immediately.
    await click(contacts, "You");
    upload = Promise.withResolvers<void>();
    endings.push(upload.resolve);
    await addHome(contacts);
    await waitFor(
      () => expect(shownWriters()).toEqual([" by you", " by you"]),
      WAIT_OPTIONS,
    );
    expect(attributionReads()).toBe(0);

    // Releasing the upload promotes the ledger spans from local_uncommitted
    // to direct verified spans without any HTTP attribution round trip.
    upload.resolve();
    upload = null;
    await waitForPaneRuntimeToSettle();
    expect(shownWriters()).toEqual([" by you", " by you"]);

    await moveHome(contacts, "99 Queen Street");
    await waitForPaneRuntimeToSettle();
    expect(shownWriters()).toEqual([" by you", " by you"]);
    expect(notes).toEqual([]);
    expect(attributionReads()).toBe(0);
  },
  PANE_LONG_ASYNC_TEST_TIMEOUT_MS,
);
