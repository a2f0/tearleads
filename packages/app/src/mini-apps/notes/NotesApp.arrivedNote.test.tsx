import { afterEach, expect, test } from "bun:test";
import { deriveStableDocumentId } from "@tearleads/client-sdk";
import { waitFor } from "@testing-library/react";
import { interact } from "../../../test/helpers/dual-pane/dualPaneCore";
import {
  MOCK_SERVER_RESET_TIMEOUT_MS,
  useTestApiAppHandlers,
} from "../../../test/helpers/msw/server";
import {
  renderLifecyclePane,
  waitForLifecycleQuiet,
} from "../../../test/helpers/paneLifecycleTestUtils";
import {
  cleanupPaneTestEnvironment,
  PANE_LONG_ASYNC_TEST_TIMEOUT_MS,
} from "../../../test/helpers/paneTestUtils";
import {
  createAccount,
  type Install,
  installConfig,
  pairInstall,
  TIMEOUT,
} from "../../../test/helpers/removedInstallKit";
import {
  beforeOpening,
  engineOf,
  findNoteEditor,
  hasNoteEditor,
  storedNoteTexts,
  typeNote,
} from "../../../test/helpers/storedNotes";

afterEach(cleanupPaneTestEnvironment, MOCK_SERVER_RESET_TIMEOUT_MS);
afterEach(() => window.history.replaceState(null, "", "/"));

async function goOnline(install: Install, online: boolean): Promise<void> {
  await interact(() => install.sdk().network.setOnline(online));
  await waitForLifecycleQuiet();
}

/** Writes the note as the install does whose address the other one has. */
async function writeAtHome(install: Install, localId: string, text: string) {
  const { documentContainerId, organizationId } = install.sdk().session;
  if (!documentContainerId || !organizationId) throw new Error("No account.");
  await engineOf(install).dispatch({
    method: "saveDocument",
    params: {
      containerId: documentContainerId,
      documentKind: "note",
      localId,
      organizationId,
      text,
    },
  });
  await engineOf(install).dispatch({ method: "syncNow" });
}

/** An address that the laptop made, opened on the phone before the note is there. */
async function openAddressEarly() {
  useTestApiAppHandlers();
  const noteId = crypto.randomUUID();
  const laptop = renderLifecyclePane(installConfig("laptop", false));
  await createAccount(laptop);
  const phone = renderLifecyclePane(installConfig("phone", false), {
    address: `/app/notes/note/${noteId}`,
  });
  await pairInstall(phone, laptop);
  const editor = await findNoteEditor(phone.pane);
  await waitFor(() => expect(editor.disabled).toBe(false), TIMEOUT);
  expect(editor.value).toBe("");
  return { laptop, noteId, phone };
}

test(
  "a note that arrives takes the place of the blank page at its address",
  async () => {
    const { laptop, noteId, phone } = await openAddressEarly();
    expect(await storedNoteTexts(phone)).toEqual([]);
    await writeAtHome(laptop, noteId, "From the laptop.");
    await waitFor(
      async () =>
        expect((await findNoteEditor(phone.pane)).value).toBe(
          "From the laptop.",
        ),
      TIMEOUT,
    );
    await waitForLifecycleQuiet();
    expect(await storedNoteTexts(phone)).toEqual(["From the laptop."]);
    expect(await storedNoteTexts(laptop)).toEqual(["From the laptop."]);

    // It is the real note: typing changes it on both.
    await typeNote(phone.pane, "From both.");
    await waitFor(
      async () => expect(await storedNoteTexts(laptop)).toEqual(["From both."]),
      TIMEOUT,
    );
    expect(await storedNoteTexts(phone)).toEqual(["From both."]);
  },
  PANE_LONG_ASYNC_TEST_TIMEOUT_MS,
);

async function openBlankAddress() {
  useTestApiAppHandlers();
  const noteId = crypto.randomUUID();
  const address = `/app/notes/note/${noteId}`;
  const phone = renderLifecyclePane(installConfig("phone", false), {
    address,
  });
  await createAccount(phone);
  const editor = await findNoteEditor(phone.pane);
  await waitFor(() => expect(editor.disabled).toBe(false), TIMEOUT);
  return { address, noteId, phone };
}

test(
  "a note that another tab stores is edited on the page that was blank",
  async () => {
    const { noteId, phone } = await openBlankAddress();
    await writeAtHome(phone, noteId, "From the other tab.");
    await waitFor(
      async () =>
        expect((await findNoteEditor(phone.pane)).value).toBe(
          "From the other tab.",
        ),
      TIMEOUT,
    );
    await typeNote(phone.pane, "From the other tab. And here.");
    await waitForLifecycleQuiet();
    expect(await storedNoteTexts(phone)).toEqual([
      "From the other tab. And here.",
    ]);
  },
  PANE_LONG_ASYNC_TEST_TIMEOUT_MS,
);

test(
  "a page that has text stays when the note arrives",
  async () => {
    const { address, noteId, phone } = await openBlankAddress();

    // The engine takes its time to store what is typed.
    const stored = Promise.withResolvers<void>();
    beforeOpening(phone, noteId, async (creates) => {
      if (creates) await stored.promise;
    });
    await typeNote(phone.pane, "Typed here.");
    // The way sync stores a note of another device.
    const arrivedId = await deriveStableDocumentId(noteId);
    await writeAtHome(phone, arrivedId, "From the laptop.");
    await waitFor(
      async () =>
        expect(await storedNoteTexts(phone)).toEqual(["From the laptop."]),
      TIMEOUT,
    );
    await waitForLifecycleQuiet();
    expect(window.location.pathname).toBe(address);
    expect((await findNoteEditor(phone.pane)).value).toBe("Typed here.");
    stored.resolve();
    await waitFor(
      async () => expect(await storedNoteTexts(phone)).toContain("Typed here."),
      TIMEOUT,
    );
  },
  PANE_LONG_ASYNC_TEST_TIMEOUT_MS,
);

test.each(["slow", "refused"] as const)(
  "an address is left for the arrived note only if it is blank: %s opening",
  async (fate) => {
    const { phone } = await openBlankAddress();
    const noteId = crypto.randomUUID();
    const arrivedId = await deriveStableDocumentId(noteId);
    // The server would take this for a new note, and give it another ID.
    await goOnline(phone, false);
    await writeAtHome(phone, arrivedId, "From the laptop.");
    await waitForLifecycleQuiet();

    const answered = Promise.withResolvers<void>();
    beforeOpening(phone, noteId, async () => {
      if (fate === "refused") throw new Error("disk failure");
      await answered.promise;
    });
    const address = `/app/notes/note/${noteId}`;
    await interact(() => {
      window.history.pushState(null, "", address);
      window.dispatchEvent(new PopStateEvent("popstate"));
    });
    await waitForLifecycleQuiet();
    expect(hasNoteEditor(phone.pane)).toBe(false);
    // Nobody knows yet whether a note is stored under this address.
    expect(window.location.pathname).toBe(address);
    if (fate === "refused") return;

    answered.resolve();
    await waitFor(
      async () =>
        expect((await findNoteEditor(phone.pane)).value).toBe(
          "From the laptop.",
        ),
      TIMEOUT,
    );
    expect(window.location.pathname).toEndWith(`/note/${arrivedId}`);
  },
  PANE_LONG_ASYNC_TEST_TIMEOUT_MS,
);

test.each(["laptop", "phone"] as const)(
  "a note typed at an address keeps both texts if the %s is first online",
  async (first) => {
    const { laptop, noteId, phone } = await openAddressEarly();
    await goOnline(phone, false);
    await goOnline(laptop, false);
    await writeAtHome(laptop, noteId, "From the laptop.");
    await typeNote(phone.pane, "Typed here.");
    const order = first === "laptop" ? [laptop, phone] : [phone, laptop];
    for (const install of order) await goOnline(install, true);

    await waitFor(async () => {
      const [text = "", ...more] = await storedNoteTexts(phone);
      expect(more).toEqual([]);
      expect(text).toContain("From the laptop.");
      expect(text).toContain("Typed here.");
      expect(await storedNoteTexts(laptop)).toEqual([text]);
      expect((await findNoteEditor(phone.pane)).value).toBe(text);
    }, TIMEOUT);
  },
  PANE_LONG_ASYNC_TEST_TIMEOUT_MS,
);
