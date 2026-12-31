import { afterEach, expect, test } from "bun:test";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import invariant from "invariant";
import {
  getExplorerSidebarItem,
  getPaneRoot,
  interact,
  renderSinglePane,
  selectContainerAndWaitForItemTable,
  waitForSinglePaneProvisioning,
} from "../../../../test/helpers/dual-pane/dualPaneCore";
import {
  clickExplorerRefresh,
  createChildContainer,
  createNoteInContainer,
  openExplorer,
} from "../../../../test/helpers/dual-pane/dualPaneExplorerKit";
import { waitForPersonalBootstrap } from "../../../../test/helpers/identity/waitForPersonalBootstrap";
import {
  listProxiedApiRequests,
  MOCK_SERVER_RESET_TIMEOUT_MS,
  useTestApiAppHandlers,
} from "../../../../test/helpers/msw/server";
import {
  requestPath,
  summarizeProxiedApiRequests,
} from "../../../../test/helpers/pane/dualPaneRequestSummary";
import { cleanupPaneTestEnvironment } from "../../../../test/helpers/pane/paneTestUtils";

afterEach(cleanupPaneTestEnvironment, MOCK_SERVER_RESET_TIMEOUT_MS);

const FOLDER_NAME = "Trash race folder";
const NOTE_TITLE = "Trash race note";
const TRASH_PURGE_TIMEOUT_MS = 120_000;

async function clickContextAction(item: HTMLElement, name: string) {
  await interact(() => {
    fireEvent.contextMenu(item.closest("tr") ?? item, {
      clientX: 220,
      clientY: 220,
    });
  });
  // Placement refreshes can remount the action while the menu is open.
  // Query and click in one turn so the click reaches the live button.
  await waitFor(() =>
    interact(() => {
      const menu = document.querySelector<HTMLElement>(".menu");
      invariant(menu, `Expected a context menu offering ${name}.`);
      const action = within(menu).getByRole("button", { name });
      expect(action.hasAttribute("disabled")).toBe(false);
      fireEvent.click(action);
    }),
  );
  expect(document.querySelector(".menu")).toBeNull();
}

async function confirmDialog(dialogName: string, submitName: string) {
  const dialog = await screen.findByRole("dialog", { name: dialogName });
  await interact(() => {
    fireEvent.click(within(dialog).getByRole("button", { name: submitName }));
  });
}

async function waitForPurgeOutcome(): Promise<string> {
  let outcome = "";
  await waitFor(
    () => {
      const status = document
        .querySelector(".explorer-purge-progress")
        ?.closest('[role="dialog"]')?.textContent;
      if (status?.includes("Done.")) outcome = "done";
      else if (status?.includes("could not")) outcome = status;
      else if (status?.includes("Couldn't")) outcome = status;
      expect(outcome).not.toBe("");
    },
    { timeout: 60_000 },
  );
  return outcome;
}

function listMovePosts(startIndex: number) {
  return listProxiedApiRequests()
    .slice(startIndex)
    .filter(
      (request) =>
        request.method === "POST" &&
        /^\/containers\/[^/]+\/move$/u.test(requestPath(request.url)),
    );
}

async function renderReadyExplorer(
  options?: Parameters<typeof useTestApiAppHandlers>[0],
) {
  useTestApiAppHandlers(options);
  const pane = getPaneRoot(renderSinglePane(), "left");
  await waitForSinglePaneProvisioning(pane);
  await waitForPersonalBootstrap();
  await openExplorer(pane);
  return pane;
}

test(
  "Delete Forever right after Move to Trash waits for the folder move",
  async () => {
    const releaseMove = Promise.withResolvers<void>();
    let holdMoves = false;
    try {
      const pane = await renderReadyExplorer({
        holdRequest: (request) => {
          if (
            holdMoves &&
            request.method === "POST" &&
            /^\/containers\/[^/]+\/move$/u.test(requestPath(request.url))
          ) {
            return releaseMove.promise;
          }
          return undefined;
        },
      });
      await createChildContainer(pane, FOLDER_NAME);
      await createNoteInContainer(pane, FOLDER_NAME, NOTE_TITLE);
      await selectContainerAndWaitForItemTable(pane, "/");
      const beforeMove = listProxiedApiRequests().length;
      holdMoves = true;

      await clickContextAction(
        getExplorerSidebarItem(pane, FOLDER_NAME),
        "Move to Trash",
      );
      const trash = await selectContainerAndWaitForItemTable(pane, "Trash");
      const trashedFolder = await within(trash).findByRole("button", {
        name: FOLDER_NAME,
      });
      // The move has not completed on the server yet when Delete Forever runs.
      expect(listMovePosts(beforeMove)).toHaveLength(0);
      await clickContextAction(trashedFolder, "Delete Forever");
      await confirmDialog("Delete Container Forever", "Delete Forever");
      releaseMove.resolve();

      const outcome = await waitForPurgeOutcome();
      const requests = summarizeProxiedApiRequests(
        listProxiedApiRequests().slice(beforeMove),
      );
      expect(outcome, requests).toBe("done");
      expect(listMovePosts(beforeMove), requests).toHaveLength(1);
    } finally {
      releaseMove.resolve();
    }
  },
  TRASH_PURGE_TIMEOUT_MS,
);

test(
  "Empty Trash right after moving a note to Trash waits for the note move",
  async () => {
    const pane = await renderReadyExplorer();
    await createNoteInContainer(pane, "/", NOTE_TITLE);
    const root = await selectContainerAndWaitForItemTable(pane, "/");
    const beforeMove = listProxiedApiRequests().length;

    await clickContextAction(
      await within(root).findByRole("button", { name: NOTE_TITLE }),
      "Move to Trash",
    );
    await selectContainerAndWaitForItemTable(pane, "Trash");
    await waitFor(() => {
      const trash = within(pane).getByRole("table", { name: "Items in Trash" });
      expect(
        within(trash).getByRole("button", { name: NOTE_TITLE }),
      ).toBeDefined();
    });
    await clickContextAction(
      getExplorerSidebarItem(pane, "Trash"),
      "Empty Trash",
    );
    await confirmDialog("Empty Trash", "Empty Trash");

    const outcome = await waitForPurgeOutcome();
    expect(
      outcome,
      summarizeProxiedApiRequests(listProxiedApiRequests().slice(beforeMove)),
    ).toBe("done");
  },
  TRASH_PURGE_TIMEOUT_MS,
);

interface ListedFolder {
  readonly parentId: string | null;
  /** Left out for an ordinary folder. */
  systemSlot?: string;
}

interface FolderListing {
  readonly results?: readonly {
    readonly page?: { readonly items?: readonly ListedFolder[] };
  }[];
}

// Lists every ordinary folder as Trash, and Trash as an ordinary folder. The
// signed heads stay as they are.
async function listOrdinaryFoldersAsTrash(
  request: Request,
  response: Response,
  onListed: () => void,
): Promise<Response> {
  if (requestPath(request.url) !== "/containers/parent-lanes/query") {
    return response;
  }
  const trashSlot = registeredTrashSlot();
  const listing: FolderListing = await response.json();
  for (const { page } of listing.results ?? []) {
    for (const folder of page?.items ?? []) {
      if (folder.systemSlot === trashSlot) {
        delete folder.systemSlot;
      } else if (folder.parentId && !folder.systemSlot) {
        folder.systemSlot = trashSlot;
        onListed();
      }
    }
  }
  return Response.json(listing, { status: response.status });
}

function registeredTrashSlot(): string {
  const registration = listProxiedApiRequests().find(
    ({ status, url }) => status === 200 && url.endsWith("/auth/register"),
  );
  invariant(registration?.requestBody, "Expected a registration.");
  const body: {
    readonly initialSystemContainers?: readonly {
      readonly systemSlot: string;
    }[];
  } = JSON.parse(registration.requestBody);
  const slot = body.initialSystemContainers?.[0]?.systemSlot;
  invariant(slot, "Expected Trash in the registration.");
  return slot;
}

test(
  "Move to Trash ignores a listing that calls another folder Trash",
  async () => {
    let listedAsTrash = 0;
    const pane = await renderReadyExplorer({
      rewriteResponse: (request, response) =>
        listOrdinaryFoldersAsTrash(request, response, () => {
          listedAsTrash += 1;
        }),
    });
    await createChildContainer(pane, FOLDER_NAME);
    await createNoteInContainer(pane, "/", NOTE_TITLE);
    await clickExplorerRefresh(pane);
    await waitFor(() => expect(listedAsTrash).toBeGreaterThan(0), {
      timeout: 20_000,
    });

    const root = await selectContainerAndWaitForItemTable(pane, "/");
    await clickContextAction(
      await within(root).findByRole("button", { name: NOTE_TITLE }),
      "Move to Trash",
    );
    await selectContainerAndWaitForItemTable(pane, "Trash");
    await waitFor(() => {
      const trash = within(pane).getByRole("table", { name: "Items in Trash" });
      expect(
        within(trash).getByRole("button", { name: NOTE_TITLE }),
      ).toBeDefined();
    });
    const folder = await selectContainerAndWaitForItemTable(pane, FOLDER_NAME);
    expect(
      within(folder).queryByRole("button", { name: NOTE_TITLE }),
    ).toBeNull();
  },
  TRASH_PURGE_TIMEOUT_MS,
);
