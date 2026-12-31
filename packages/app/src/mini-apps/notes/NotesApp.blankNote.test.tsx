import { afterEach, expect, onTestFinished, test } from "bun:test";
import {
  hasPendingEngineDocumentWrites,
  readEngineUnstoredDocuments,
  registerEngineDocumentWriteProbe,
} from "@tearleads/client-sdk/engine-workflows";
import { fireEvent, waitFor, within } from "@testing-library/react";
import { interact } from "../../../test/helpers/dual-pane/dualPaneCore";
import { openMiniApp } from "../../../test/helpers/dual-pane/dualPaneMiniAppKit";
import {
  signedIn,
  TIMEOUT,
} from "../../../test/helpers/identity/removedInstallKit";
import {
  listProxiedApiRequests,
  MOCK_SERVER_RESET_TIMEOUT_MS,
  useTestApiAppHandlers,
} from "../../../test/helpers/msw/server";
import {
  renderLifecyclePane,
  waitForLifecycleQuiet,
} from "../../../test/helpers/pane/paneLifecycleTestUtils";
import {
  cleanupPaneTestEnvironment,
  createTestHostConfig,
  generateIdentityAndWaitForDb,
  PANE_LONG_ASYNC_TEST_TIMEOUT_MS,
  waitForPaneRuntimeToSettle,
} from "../../../test/helpers/pane/paneTestUtils";
import { forceTabletRoutedTier } from "../../../test/helpers/pane/routedPaneTestUtils";
import {
  beforeOpening,
  engineOf,
  findNoteEditor,
  hasNoteEditor,
  holdDocumentList,
  storedNotes,
  storedNoteTexts,
  typeNote,
} from "../../../test/helpers/storedNotes";
import { NOTES_LABELS } from "./labels";

afterEach(cleanupPaneTestEnvironment, MOCK_SERVER_RESET_TIMEOUT_MS);
afterEach(() => window.history.replaceState(null, "", "/"));

const BLANK = "Untitled note";

function rowTitles(window: HTMLElement): (string | null)[] {
  return [...window.querySelectorAll(".mini-app-row")].map(
    (row) => row.textContent,
  );
}

async function openSignedInBlankNote() {
  useTestApiAppHandlers();
  const install = renderLifecyclePane(
    createTestHostConfig({
      autoProvisionIdentity: true,
      reopenableEngineVaults: false,
    }),
  );
  await waitFor(() => expect(signedIn(install)).toBe(true), TIMEOUT);
  await waitForLifecycleQuiet();
  const sentBefore = listProxiedApiRequests().length;
  const window = await openMiniApp(install.pane, "Notes");
  const editor = await findNoteEditor(window);
  await waitFor(() => expect(editor.disabled).toBe(false), TIMEOUT);
  await waitFor(() => expect(rowTitles(window)).toEqual([BLANK]), TIMEOUT);
  return { install, sentBefore, window };
}

async function openBlankNote() {
  const install = renderLifecyclePane(createTestHostConfig());
  await generateIdentityAndWaitForDb(install.view);
  const window = await openMiniApp(install.pane, "Notes");
  const editor = await findNoteEditor(window);
  await waitFor(() => expect(editor.disabled).toBe(false), TIMEOUT);
  await waitFor(() => expect(rowTitles(window)).toEqual([BLANK]), TIMEOUT);
  return { install, window };
}

async function openRoutedBlankNote(address: string) {
  const install = renderLifecyclePane(createTestHostConfig(), { address });
  const generateButton = await within(install.pane).findByRole(
    "button",
    { name: "Generate Key Pair" },
    TIMEOUT,
  );
  await interact(() => {
    fireEvent.click(generateButton);
  });
  await expectBlankPage(install.pane);
  return install;
}

async function pressNewNote(window: HTMLElement): Promise<void> {
  await interact(() => {
    fireEvent.click(within(window).getByRole("menuitem", { name: "File" }));
  });
  const action = await within(window).findByRole("menuitem", {
    name: NOTES_LABELS.newNoteAction,
  });
  await interact(() => {
    fireEvent.click(action);
  });
}

/** Opens the menu of a note, and returns its action "Move to Trash". */
async function findTrashAction(window: HTMLElement, title: string) {
  const row = within(window).getByRole("button", { name: title });
  await interact(() => {
    fireEvent.contextMenu(row, { clientX: 50, clientY: 50 });
  });
  const menu = document.querySelector<HTMLElement>(".menu");
  if (!menu) throw new Error("Expected the menu of the note.");
  return within(menu).getByRole<HTMLButtonElement>("button", {
    name: NOTES_LABELS.deleteNoteAction,
  });
}

async function moveToTrash(window: HTMLElement, title: string) {
  const action = await findTrashAction(window, title);
  await interact(() => {
    fireEvent.click(action);
  });
}

async function expectBlankPage(window: HTMLElement): Promise<void> {
  await waitFor(async () => {
    const editor = await findNoteEditor(window);
    expect(editor.value).toBe("");
    expect(editor.disabled).toBe(false);
  }, TIMEOUT);
}

test(
  "Notes that is opened and left again stores and sends nothing",
  async () => {
    const { install, sentBefore, window } = await openSignedInBlankNote();
    // Pressed twice, New Note stays on the page that is blank already.
    await pressNewNote(window);
    await pressNewNote(window);
    expect(rowTitles(window)).toEqual([BLANK]);
    await closeWindow(window);
    await waitForLifecycleQuiet();
    expect(await storedNotes(install)).toEqual([]);
    const written = listProxiedApiRequests()
      .slice(sentBefore)
      .filter(({ method, url }) => method !== "GET" && url.includes("/doc"));
    expect(written.map(({ method, url }) => `${method} ${url}`)).toEqual([]);
  },
  PANE_LONG_ASYNC_TEST_TIMEOUT_MS,
);

test(
  "the first key stores one note, also if the page is left at once",
  async () => {
    const { install, window } = await openBlankNote();
    const editor = await findNoteEditor(window);
    await interact(() => {
      for (const value of ["M", "Mi", "Milk"]) {
        fireEvent.change(editor, { target: { value } });
      }
    });
    await waitFor(() => expect(rowTitles(window)).toEqual(["Milk"]), TIMEOUT);
    await pressNewNote(window);
    await expectBlankPage(window);
    expect(rowTitles(window)).toEqual([BLANK, "Milk"]);

    // The next note is left right after its first key.
    const next = await findNoteEditor(window);
    await interact(() => {
      fireEvent.change(next, { target: { value: "Bread" } });
      fireEvent.click(within(window).getByRole("button", { name: "Milk" }));
    });
    await waitFor(
      () => expect(rowTitles(window)).toEqual(["Bread", "Milk"]),
      TIMEOUT,
    );
    expect((await findNoteEditor(window)).value).toBe("Milk");
    expect((await storedNoteTexts(install)).sort()).toEqual(["Bread", "Milk"]);
  },
  PANE_LONG_ASYNC_TEST_TIMEOUT_MS,
);

test(
  "the first file stores one note with the file in it",
  async () => {
    const { install, window } = await openBlankNote();
    const input = window.querySelector<HTMLInputElement>(
      "input.note-document-file-input",
    );
    if (!input) throw new Error("Expected the file input.");
    const file = new File(["Milk"], "list.txt", { type: "text/plain" });
    await interact(() => {
      fireEvent.change(input, { target: { files: [file] } });
    });
    await within(window).findByText("list.txt", {}, TIMEOUT);
    await waitFor(
      async () => expect(await storedNotes(install)).toHaveLength(1),
      TIMEOUT,
    );
    const [note, ...more] = await storedNotes(install);
    expect(more).toEqual([]);
    const read = await engineOf(install).dispatch({
      localId: note?.localId ?? "",
      method: "readDocument",
    });
    expect(read).toMatchObject({
      document: { attachments: [{ name: "list.txt" }], text: "" },
    });
  },
  PANE_LONG_ASYNC_TEST_TIMEOUT_MS,
);

test(
  "a blank note is not put into the trash, and none is stored after the last one",
  async () => {
    const { install, window } = await openBlankNote();
    await moveToTrash(window, BLANK);
    await expectBlankPage(window);
    await typeNote(window, "Milk");
    await waitFor(() => expect(rowTitles(window)).toEqual(["Milk"]), TIMEOUT);

    await pressNewNote(window);
    await expectBlankPage(window);
    await moveToTrash(window, BLANK);
    await waitFor(() => expect(rowTitles(window)).toEqual(["Milk"]), TIMEOUT);
    expect((await findNoteEditor(window)).value).toBe("Milk");

    await moveToTrash(window, "Milk");
    await waitFor(() => expect(rowTitles(window)).toEqual([BLANK]), TIMEOUT);
    await expectBlankPage(window);
    await waitForPaneRuntimeToSettle();
    expect(await storedNoteTexts(install)).toEqual(["Milk"]);
  },
  PANE_LONG_ASYNC_TEST_TIMEOUT_MS,
);

test.each(["slow", "refused"] as const)(
  "a stored note is put into the trash, also if its opening is %s",
  async (fate) => {
    const { install, window } = await openBlankNote();
    await typeNote(window, "Milk");
    await waitFor(() => expect(rowTitles(window)).toEqual(["Milk"]), TIMEOUT);
    const [milk] = await storedNotes(install);
    await pressNewNote(window);
    await expectBlankPage(window);
    await typeNote(window, "Bread");
    const both = ["Bread", "Milk"];
    await waitFor(() => expect(rowTitles(window)).toEqual(both), TIMEOUT);
    await waitForPaneRuntimeToSettle();

    const opened = Promise.withResolvers<void>();
    const answered = Promise.withResolvers<void>();
    beforeOpening(install, milk?.localId ?? "", async () => {
      opened.resolve();
      if (fate === "refused") throw new Error("disk failure");
      await answered.promise;
    });
    await interact(() => {
      fireEvent.click(within(window).getByRole("button", { name: "Milk" }));
    });
    await opened.promise;
    await waitFor(() => expect(hasNoteEditor(window)).toBe(false), TIMEOUT);
    await moveToTrash(window, "Milk");
    await waitFor(() => expect(rowTitles(window)).toEqual(["Bread"]), TIMEOUT);
    answered.resolve();
    await waitForPaneRuntimeToSettle();
    expect(rowTitles(window)).toEqual(["Bread"]);
    expect((await findNoteEditor(window)).value).toBe("Bread");
    expect((await storedNoteTexts(install)).sort()).toEqual(both);
  },
  PANE_LONG_ASYNC_TEST_TIMEOUT_MS,
);

/** "Milk" is stored. "Bread" is refused, or the engine takes its time. */
async function openUnstoredNote(fate: "refused" | "slow") {
  const { install, window } = await openBlankNote();
  await typeNote(window, "Milk");
  await waitFor(() => expect(rowTitles(window)).toEqual(["Milk"]), TIMEOUT);
  await pressNewNote(window);
  await expectBlankPage(window);
  const works = Promise.withResolvers<void>();
  const disk = { full: fate === "refused" };
  beforeOpening(install, null, async (creates) => {
    if (creates && disk.full) throw new Error("disk full");
    if (creates && fate === "slow") await works.promise;
  });
  await typeNote(window, "Bread");
  await waitFor(
    () => expect(hasPendingEngineDocumentWrites(engineOf(install))).toBe(true),
    TIMEOUT,
  );
  const repairDisk = () => {
    disk.full = false;
    works.resolve();
  };
  return { install, repairDisk, window };
}

async function selectNote(window: HTMLElement, name: string): Promise<void> {
  const row = await within(window).findByRole("button", { name });
  await interact(() => {
    fireEvent.click(row);
  });
  await waitForPaneRuntimeToSettle();
}

async function closeWindow(window: HTMLElement): Promise<void> {
  await interact(() => {
    fireEvent.click(
      within(window).getByRole("button", { name: "Close window" }),
    );
  });
  await waitFor(() => expect(window.isConnected).toBe(false), TIMEOUT);
}

test.each(["refused", "slow"] as const)(
  "text that is not stored can be reached after every way out: %s",
  async (fate) => {
    const { install, repairDisk, window } = await openUnstoredNote(fate);
    const expectBread = async (root: HTMLElement) =>
      await waitFor(
        async () => expect((await findNoteEditor(root)).value).toBe("Bread"),
        TIMEOUT,
      );
    await selectNote(window, "Milk");
    await waitFor(
      async () => expect((await findNoteEditor(window)).value).toBe("Milk"),
      TIMEOUT,
    );
    expect(rowTitles(window)).toEqual([BLANK, "Milk"]);
    await selectNote(window, BLANK);
    await expectBread(window);

    // Only a stored note can be moved.
    expect((await findTrashAction(window, "Milk")).disabled).toBe(false);
    const trash = await findTrashAction(window, BLANK);
    expect(trash.disabled).toBe(true);
    await interact(() => {
      fireEvent.click(trash);
    });
    await waitForPaneRuntimeToSettle();
    expect(rowTitles(window)).toEqual([BLANK, "Milk"]);
    await expectBread(window);

    await pressNewNote(window);
    await expectBlankPage(window);
    expect(rowTitles(window)).toEqual([BLANK, BLANK, "Milk"]);
    await closeWindow(window);
    // The browser asks before it leaves the page.
    expect(hasPendingEngineDocumentWrites(engineOf(install))).toBe(true);
    const next = await openMiniApp(install.pane, "Notes");
    await expectBread(next);
    expect(rowTitles(next)).toEqual([BLANK, "Milk"]);
    // What another app could not store is no note.
    registerEngineDocumentWriteProbe(engineOf(install), "a-contact", {
      hasQueuedWrites: () => false,
      hasUnsavedLocalEdits: () => false,
      unsaved: () => "none",
      unstored: () => ({
        containerId: null,
        documentId: null,
        documentKind: "contact",
        localId: "a-contact",
      }),
    });

    const showList = holdDocumentList(install);
    repairDisk();
    const text = fate === "refused" ? "Bread and butter" : "Bread";
    if (fate === "refused") await typeNote(next, text);
    const client = engineOf(install);
    await waitFor(
      () => expect(readEngineUnstoredDocuments(client)).toHaveLength(1),
      TIMEOUT,
    );
    await waitForPaneRuntimeToSettle();
    // It is stored, and the list does not have it yet.
    expect(rowTitles(next)).toEqual([BLANK, "Milk"]);
    expect((await findNoteEditor(next)).value).toBe(text);
    const longer = `${text} now`;
    await typeNote(next, longer);
    showList();
    await waitFor(
      () => expect(rowTitles(next)).toEqual([longer, "Milk"]),
      TIMEOUT,
    );
    await waitForPaneRuntimeToSettle();
    expect((await findNoteEditor(next)).value).toBe(longer);
    expect((await storedNoteTexts(install)).sort()).toEqual([longer, "Milk"]);
    expect(hasPendingEngineDocumentWrites(engineOf(install))).toBe(false);
  },
  PANE_LONG_ASYNC_TEST_TIMEOUT_MS,
);

test(
  "a note deleted while it is open does not come back by typing",
  async () => {
    const restoreMatchMedia = forceTabletRoutedTier();
    onTestFinished(restoreMatchMedia);
    const install = await openRoutedBlankNote("/app/notes");
    await typeNote(install.pane, "Milk");
    await waitFor(
      async () => expect(await storedNoteTexts(install)).toEqual(["Milk"]),
      TIMEOUT,
    );
    const [note] = await storedNotes(install);
    const address = window.location.pathname;
    expect(rowTitles(install.pane)).toEqual(["Milk"]);
    expect(address).toEndWith(`/note/${note?.localId}`);
    await waitForPaneRuntimeToSettle();

    await engineOf(install).dispatch({
      force: true,
      localId: note?.localId ?? "",
      method: "deleteDocument",
    });
    await waitFor(
      () =>
        expect(rowTitles(install.pane)).toEqual([
          NOTES_LABELS.sidebarEmptyCreateShort,
        ]),
      TIMEOUT,
    );
    expect(window.location.pathname).toBe(address);
    await typeNote(install.pane, "Milk and");
    await typeNote(install.pane, "Milk and bread");
    // The page keeps what was typed, and says that it is not saved.
    await within(install.pane).findByText(/deleted/u, {}, TIMEOUT);
    expect((await findNoteEditor(install.pane)).value).toBe("Milk and bread");
    await waitForPaneRuntimeToSettle();
    expect(await storedNotes(install)).toEqual([]);
  },
  PANE_LONG_ASYNC_TEST_TIMEOUT_MS,
);

test(
  "New Note stays on the blank note, and leaves one that has text",
  async () => {
    const install = await openRoutedBlankNote("/app/notes");
    const pressButton = () =>
      fireEvent.click(
        within(install.pane).getByRole("button", {
          name: NOTES_LABELS.newNoteAction,
        }),
      );
    const blank = window.location.pathname;
    expect(blank).toMatch(/note\/[^/]+$/u);
    const visited = window.history.length;
    await interact(pressButton);
    await interact(pressButton);
    expect(window.location.pathname).toBe(blank);
    expect(window.history.length).toBe(visited);

    // Nobody has listed the typed note yet.
    const editor = await findNoteEditor(install.pane);
    await interact(() => {
      fireEvent.change(editor, { target: { value: "Milk" } });
      pressButton();
    });
    expect(window.location.pathname).not.toBe(blank);
    await expectBlankPage(install.pane);
    await waitFor(
      async () => expect(await storedNoteTexts(install)).toEqual(["Milk"]),
      TIMEOUT,
    );
  },
  PANE_LONG_ASYNC_TEST_TIMEOUT_MS,
);

test(
  "a blank note that is opened again by its address is still not stored",
  async () => {
    const address = `/app/notes/note/${crypto.randomUUID()}`;
    const install = await openRoutedBlankNote(address);
    await waitForPaneRuntimeToSettle();
    expect(await storedNotes(install)).toEqual([]);
    await typeNote(install.pane, "Milk");
    await waitFor(
      async () =>
        expect(await storedNotes(install)).toEqual([
          { localId: address.split("/").at(-1) ?? "", text: "Milk" },
        ]),
      TIMEOUT,
    );
    expect(window.location.pathname).toBe(address);
  },
  PANE_LONG_ASYNC_TEST_TIMEOUT_MS,
);
