import { afterEach, expect, test } from "bun:test";
import { deriveStableDocumentId } from "@tearleads/client-sdk";
import { fireEvent, waitFor, within } from "@testing-library/react";
import { interact } from "../../../test/helpers/dual-pane/dualPaneCore";
import {
  type Install,
  pairInstall,
  signedIn,
  TIMEOUT,
} from "../../../test/helpers/identity/removedInstallKit";
import {
  MOCK_SERVER_RESET_TIMEOUT_MS,
  useTestApiAppHandlers,
} from "../../../test/helpers/msw/server";
import {
  listLifecyclePendingWritesCount,
  renderLifecyclePane,
  waitForLifecycleQuiet,
} from "../../../test/helpers/pane/paneLifecycleTestUtils";
import {
  cleanupPaneTestEnvironment,
  createTestHostConfig,
  PANE_LONG_ASYNC_TEST_TIMEOUT_MS,
  waitForPaneRuntimeToSettle,
} from "../../../test/helpers/pane/paneTestUtils";
import {
  beforeOpening,
  engineOf,
  findNoteEditor,
  hasNoteEditor,
  storedNoteTexts,
  typeNote,
} from "../../../test/helpers/storedNotes";
import { NOTES_LABELS } from "./labels";

afterEach(cleanupPaneTestEnvironment, MOCK_SERVER_RESET_TIMEOUT_MS);
afterEach(() => window.history.replaceState(null, "", "/"));

async function goOnline(install: Install, online: boolean): Promise<void> {
  await interact(() => install.sdk().network.setOnline(online));
  if (online) {
    await waitFor(
      async () =>
        expect(
          await listLifecyclePendingWritesCount(
            install.sdk(),
            install.engineClient(),
          ),
        ).toBe(0),
      TIMEOUT,
    );
  }
  await waitForPaneRuntimeToSettle();
}

/** Writes the note on a signed-in install and pushes it to the server. */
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

/** Writes the note directly into a local-only install's engine. */
async function writeLocalNote(install: Install, localId: string, text: string) {
  const { documentContainerId } = install.sdk().session;
  if (!documentContainerId) throw new Error("No root container.");
  await engineOf(install).dispatch({
    method: "saveDocument",
    params: {
      containerId: documentContainerId,
      documentKind: "note",
      localId,
      text,
    },
  });
}

/** Writes a note into a local-only install and waits for it to appear in the UI list. */
async function deliverLocalNote(
  install: Install,
  localId: string,
  text: string,
) {
  await writeLocalNote(install, localId, text);
  await within(install.pane).findByRole("button", { name: text }, TIMEOUT);
}

async function expectEditorValue(pane: HTMLElement, value: string) {
  await waitFor(
    async () => expect((await findNoteEditor(pane)).value).toBe(value),
    TIMEOUT,
  );
}

/** An address that the laptop made, opened on the phone before the note is there. */
async function openAddressEarly() {
  useTestApiAppHandlers();
  const noteId = crypto.randomUUID();
  const laptop = renderLifecyclePane(
    createTestHostConfig({
      autoProvisionIdentity: true,
      reopenableEngineVaults: false,
    }),
  );
  await waitFor(() => expect(signedIn(laptop)).toBe(true), TIMEOUT);
  await waitForPaneRuntimeToSettle();
  const phone = renderLifecyclePane(
    createTestHostConfig({
      autoProvisionIdentity: true,
      promptAccountName: true,
      reopenableEngineVaults: false,
    }),
    { address: `/app/notes/note/${noteId}` },
  );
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

/** What the page sees of Back and Forward. */
async function goTo(address: string): Promise<void> {
  await interact(() => {
    window.history.pushState(null, "", address);
    window.dispatchEvent(new PopStateEvent("popstate"));
  });
  await waitForPaneRuntimeToSettle();
}

async function openBlankAddress() {
  const noteId = crypto.randomUUID();
  const address = `/app/notes/note/${noteId}`;
  const phone = renderLifecyclePane(createTestHostConfig(), { address });
  const generateButton = await within(phone.pane).findByRole(
    "button",
    { name: "Generate Key Pair" },
    TIMEOUT,
  );
  await interact(() => {
    fireEvent.click(generateButton);
  });
  const editor = await findNoteEditor(phone.pane);
  await waitFor(() => {
    expect(editor.disabled).toBe(false);
    expect(phone.sdk().session.documentContainerId).toBeTruthy();
  }, TIMEOUT);
  return { address, noteId, phone };
}

test(
  "a note that another tab stores is edited on the page that was blank",
  async () => {
    const { noteId, phone } = await openBlankAddress();
    await writeLocalNote(phone, noteId, "From the other tab.");
    await expectEditorValue(phone.pane, "From the other tab.");
    await typeNote(phone.pane, "From the other tab. And here.");
    await waitFor(
      async () =>
        expect(await storedNoteTexts(phone)).toEqual([
          "From the other tab. And here.",
        ]),
      TIMEOUT,
    );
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
    // Wait until the UI's note directory has actually observed the arrived note
    // so `useArrivedNote` has had its chance to switch routes if the guard broke.
    const arrivedId = await deriveStableDocumentId(noteId);
    await deliverLocalNote(phone, arrivedId, "From the laptop.");
    await waitForPaneRuntimeToSettle();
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
    await deliverLocalNote(phone, arrivedId, "From the laptop.");

    const opened = Promise.withResolvers<void>();
    const answered = Promise.withResolvers<void>();
    beforeOpening(phone, noteId, async () => {
      opened.resolve();
      if (fate === "refused") throw new Error("disk failure");
      await answered.promise;
    });
    const address = `/app/notes/note/${noteId}`;
    await goTo(address);
    await opened.promise;
    expect(hasNoteEditor(phone.pane)).toBe(false);
    // Nobody knows yet whether a note is stored under this address.
    expect(window.location.pathname).toBe(address);
    if (fate === "refused") return;

    answered.resolve();
    await expectEditorValue(phone.pane, "From the laptop.");
    expect(window.location.pathname).toEndWith(`/note/${arrivedId}`);
  },
  PANE_LONG_ASYNC_TEST_TIMEOUT_MS,
);

test(
  "a note that arrived while another one was open is there after Back",
  async () => {
    const { address, noteId, phone } = await openBlankAddress();
    const name = "Another note.";
    await deliverLocalNote(phone, crypto.randomUUID(), name);
    const row = await within(phone.pane).findByRole("button", { name });
    await interact(() => {
      fireEvent.click(row);
    });
    await expectEditorValue(phone.pane, name);

    const arrivedId = await deriveStableDocumentId(noteId);
    await deliverLocalNote(phone, arrivedId, "From the laptop.");
    await goTo(address);
    await expectEditorValue(phone.pane, "From the laptop.");
    expect(window.location.pathname).toEndWith(`/note/${arrivedId}`);
  },
  PANE_LONG_ASYNC_TEST_TIMEOUT_MS,
);

test.each(["stored", "refused"] as const)(
  "text typed at an address is there after Back, also if it is left at once: %s",
  async (fate) => {
    const { address, noteId, phone } = await openBlankAddress();
    beforeOpening(phone, noteId, async (creates) => {
      if (creates && fate === "refused") throw new Error("disk full");
    });
    const editor = await findNoteEditor(phone.pane);
    await interact(() => {
      fireEvent.change(editor, { target: { value: "Typed here." } });
      window.history.pushState(null, "", "/app/notes/note/another-note");
      window.dispatchEvent(new PopStateEvent("popstate"));
    });
    await expectEditorValue(phone.pane, "");
    if (fate === "stored") {
      await waitFor(
        async () =>
          expect(await storedNoteTexts(phone)).toEqual(["Typed here."]),
        TIMEOUT,
      );
    } else {
      await waitForPaneRuntimeToSettle();
      expect(await storedNoteTexts(phone)).toEqual([]);
    }
    await goTo(address);
    await expectEditorValue(phone.pane, "Typed here.");
  },
  PANE_LONG_ASYNC_TEST_TIMEOUT_MS,
);

test(
  "a refused note that is selected in the list keeps its place on the server",
  async () => {
    const { address, phone } = await openBlankAddress();
    const { documentContainerId } = phone.sdk().session;
    const [noteId, documentId] = [crypto.randomUUID(), crypto.randomUUID()];
    const createdAs: unknown[] = [];
    beforeOpening(phone, noteId, async (creates, target) => {
      if (!creates) return;
      createdAs.push(target);
      throw new Error("disk full");
    });
    const folder = `/app/notes/containers/${documentContainerId}`;
    await goTo(`${folder}/documents/${noteId}/remote/${documentId}`);
    await typeNote(phone.pane, "Typed here.");
    await waitFor(() => expect(createdAs).toEqual([documentId]), TIMEOUT);
    await goTo(address);
    const name = "Untitled note";
    const rows = await waitFor(() => {
      const found = within(phone.pane).getAllByRole("button", { name });
      expect(found).toHaveLength(2);
      return found;
    }, TIMEOUT);
    await interact(() => {
      fireEvent.click(rows[1] as HTMLElement);
    });
    await waitFor(
      async () =>
        expect((await findNoteEditor(phone.pane)).value).toBe("Typed here."),
      TIMEOUT,
    );
    await typeNote(phone.pane, "Typed here again.");
    await waitFor(
      () => expect(createdAs).toEqual([documentId, documentId]),
      TIMEOUT,
    );
  },
  PANE_LONG_ASYNC_TEST_TIMEOUT_MS,
);

test(
  "New Note at the address of a note that is not here starts another one",
  async () => {
    const { laptop, noteId, phone } = await openAddressEarly();
    await interact(() => {
      fireEvent.click(
        within(phone.pane).getByRole("button", {
          name: NOTES_LABELS.newNoteAction,
        }),
      );
    });
    await waitForPaneRuntimeToSettle();
    await typeNote(phone.pane, "New here.");
    await writeAtHome(laptop, noteId, "From the laptop.");
    await waitFor(async () => {
      const texts = await storedNoteTexts(phone);
      expect(texts.sort()).toEqual(["From the laptop.", "New here."]);
    }, TIMEOUT);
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
    await waitFor(
      async () => expect(await storedNoteTexts(phone)).toEqual(["Typed here."]),
      TIMEOUT,
    );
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
