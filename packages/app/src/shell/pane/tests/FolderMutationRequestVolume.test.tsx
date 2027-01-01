import { afterEach, expect, test } from "bun:test";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import invariant from "invariant";
import {
  DUAL_PANE_TEST_TIMEOUT_MS,
  getExplorerSidebarItem,
  getPaneRoot,
  interact,
  renderSinglePane,
  selectContainerAndWaitForItemTable,
  waitForSinglePaneProvisioning,
} from "../../../../test/helpers/dual-pane/dualPaneCore";
import {
  createChildContainer,
  createNoteInContainer,
  moveContainer,
  openExplorer,
} from "../../../../test/helpers/dual-pane/dualPaneExplorerKit";
import { waitForPersonalBootstrap } from "../../../../test/helpers/identity/waitForPersonalBootstrap";
import {
  MOCK_SERVER_RESET_TIMEOUT_MS,
  useTestApiAppHandlers,
} from "../../../../test/helpers/msw/server";
import {
  cleanupPaneTestEnvironment,
  waitForPaneRuntimeToSettle,
} from "../../../../test/helpers/pane/paneTestUtils";
import { measureWorkflowRequests } from "../../../../test/helpers/workflowRequestBudget";

afterEach(cleanupPaneTestEnvironment, MOCK_SERVER_RESET_TIMEOUT_MS);
// Compact projections recheck their public history heads; keep those reads
// separate from the existing mutation and projection-fetch budgets.
const title = "Budget note";
const folder = "Budget folder";

const BASE_POLICY_BUDGET = {
  "GET /principals/organization/:organizationId/policy": 1,
  "GET /principals/group/:groupId/policy": 0,
  "GET /principals/history": 0,
} as const;

const FOLDER_MOVE_BASE_BUDGET = {
  ...BASE_POLICY_BUDGET,
  "POST /containers/documents/query": 0,
  "POST /documents/writer-projections/query": 1,
  "GET /organizations/:organizationId/read-model": 0,
  "POST /containers/:containerId/move": 1,
  "POST /containers/parent-lanes/query": 0,
  "POST /documents/:documentId/sync": 1,
} as const;

const LINK_MUTATION = {
  method: "POST",
  path: /^\/documents\/[^/]+\/link$/u,
  count: 1,
} as const;
const UNLINK_MUTATION = {
  method: "POST",
  path: /^\/documents\/[^/]+\/unlink$/u,
  count: 1,
} as const;
const MOVE_CONTAINER_MUTATION = {
  method: "POST",
  path: /^\/containers\/[^/]+\/move$/u,
  count: 1,
} as const;

async function contextAction(item: HTMLElement, name: string) {
  await interact(() => {
    fireEvent.contextMenu(item.closest("tr") ?? item, {
      clientX: 220,
      clientY: 220,
    });
  });
  await waitFor(() =>
    interact(() => {
      const menu = document.querySelector<HTMLElement>(".menu");
      invariant(menu, "Expected document menu");
      const action = within(menu).getByRole("button", { name });
      expect(action.hasAttribute("disabled")).toBe(false);
      fireEvent.click(action);
    }),
  );
}
async function expectNote(pane: HTMLElement, name: string, present: boolean) {
  await selectContainerAndWaitForItemTable(pane, name);
  // A projection refresh can replace the table while the mutation settles.
  await waitFor(
    () => {
      const table = within(pane).getByRole("table", {
        name: `Items in ${name}`,
      });
      const note = within(table).queryByRole("button", { name: title });
      expect(Boolean(note), `${title} in ${name}`).toBe(present);
    },
    { timeout: DUAL_PANE_TEST_TIMEOUT_MS },
  );
}

async function measureBudgetedMutation(input: {
  readonly bodyBytes: { readonly request: number; readonly response: number };
  readonly byRequest: Record<string, number>;
  readonly label: string;
  readonly mutations: ReadonlyArray<{
    readonly count: number;
    readonly method: string;
    readonly path: RegExp;
  }>;
  readonly operation: () => Promise<void>;
  readonly total: number;
}) {
  await measureWorkflowRequests({
    label: input.label,
    operation: input.operation,
    budget: {
      total: input.total,
      bodyBytes: input.bodyBytes,
      byRequest: {
        ...BASE_POLICY_BUDGET,
        ...input.byRequest,
      },
    },
    mutations: input.mutations,
  });
}

async function measureFolderMove(
  pane: HTMLElement,
  input: {
    readonly bodyBytes: { readonly request: number; readonly response: number };
    readonly containerProjectionQueries: number;
    readonly destination: string;
    readonly label: string;
    readonly perform: () => Promise<void>;
    readonly total: number;
  },
) {
  await measureBudgetedMutation({
    bodyBytes: input.bodyBytes,
    byRequest: {
      ...FOLDER_MOVE_BASE_BUDGET,
      "POST /containers/writer-projections/query":
        input.containerProjectionQueries,
    },
    label: input.label,
    mutations: [MOVE_CONTAINER_MUTATION],
    operation: async () => {
      await input.perform();
      const target = await selectContainerAndWaitForItemTable(
        pane,
        input.destination,
      );
      await waitFor(() => {
        expect(
          within(target).queryByRole("button", { name: folder }) !== null,
        ).toBe(true);
      });
    },
    total: input.total,
  });
}

test("folder creation, document linking, unlinking and trash have separate request budgets", async () => {
  useTestApiAppHandlers();
  const pane = getPaneRoot(renderSinglePane(), "left");
  await waitForSinglePaneProvisioning(pane);
  await waitForPersonalBootstrap();
  await openExplorer(pane);
  // The operation discovers the directory once; completed directory,
  // Admins and public history stages need no confirmation read. The
  // create carries the folder's queued metadata as its seed, so no
  // metadata sync (and its discovery read) follows.
  // The create cites its parent's KEK state instead of carrying it:
  // 32.6 KB sent (36.4 KB before) and 2.0 KB received, the head's bundle
  // digest included (1.8 KB before); keep about 10% headroom. The create
  // sends its manifest hash, not the manifest: 32.1 KB sent; sending the
  // manifest again (32.6 KB) exceeds this ceiling. The metadata seed
  // carries its update alone and the metadata create sends its manifest
  // hash alone: ~39.7 KB sent with ML-KEM-1024 wraps and the ML-DSA-87
  // signed content-key bundle (#3588).
  await measureBudgetedMutation({
    bodyBytes: { request: 41_000, response: 2_200 },
    byRequest: {
      "POST /containers/documents/query": 1,
      "POST /containers/with-metadata-document": 1,
      "POST /documents/:documentId/sync": 0,
    },
    label: "create child folder",
    mutations: [
      {
        method: "POST",
        path: /^\/containers\/with-metadata-document$/u,
        count: 1,
      },
    ],
    operation: () => createChildContainer(pane, folder),
    total: 3,
  });
  await createNoteInContainer(pane, "/", title);
  await selectContainerAndWaitForItemTable(pane, "/");
  // The device holds the document and no attachment row for it, so the
  // link cites no blob rewraps without listing; the server's binding check
  // at commit would refuse a stale view (measured 2, 3 before). 9.6 KB sent
  // and 0.7 KB received, the head's bundle digest included; keep about 10%
  // headroom. The link sends its manifest hash, not the manifest: 9.0 KB
  // sent; sending the manifest again (9.6 KB) exceeds this ceiling.
  await measureBudgetedMutation({
    bodyBytes: { request: 14_000, response: 760 },
    byRequest: {
      "GET /documents/:documentId/attachments": 0,
      "POST /documents/:documentId/link": 1,
    },
    label: "link document to folder",
    mutations: [LINK_MUTATION],
    operation: async () => {
      const table = await selectContainerAndWaitForItemTable(pane, "/");
      await contextAction(
        within(table).getByRole("button", { name: title }),
        "Link",
      );
      const dialog = await screen.findByRole("dialog", {
        name: "Link Document",
      });
      await interact(() => {
        fireEvent.click(
          within(dialog).getByRole("combobox", {
            name: "Destination container",
          }),
        );
      });
      const option = await within(dialog).findByRole("option", {
        name: folder,
      });
      await interact(() => {
        fireEvent.click(option);
      });
      await interact(() => {
        fireEvent.click(within(dialog).getByRole("button", { name: "Link" }));
      });
      await waitFor(() => {
        expect(screen.queryByRole("dialog")).toBeNull();
      });
      await expectNote(pane, folder, true);
      await expectNote(pane, "/", true);
    },
    total: 2,
  });
  const table = await selectContainerAndWaitForItemTable(pane, "/");
  await contextAction(
    within(table).getByRole("button", { name: title }),
    "Get Info",
  );
  // Wait for Get Info to open and finish any contributor hydration before counting unlink.
  await within(pane).findByRole("tab", { name: "Links" }, { timeout: 20_000 });
  await waitForPaneRuntimeToSettle();
  await interact(() => {
    fireEvent.click(within(pane).getByRole("tab", { name: "Links" }));
  });
  // One policy check and the unlink (measured 2 in every run). The
  // unlink rotates the content key without a baseline, and signs against
  // the writer projection the link's acknowledgement primed, so it reads
  // no document projection and syncs nothing; its durable intent's
  // replay reuses the warm organization policy. No attachment listing:
  // the device holds no attachment row for the document. 18.8 KB sent
  // and 0.7 KB received; keep about 5% and 10% headroom.
  await measureBudgetedMutation({
    bodyBytes: { request: 19_800, response: 760 },
    byRequest: {
      "GET /documents/:documentId/attachments": 0,
      "POST /documents/writer-projections/query": 0,
      "POST /documents/:documentId/sync": 0,
      "POST /documents/:documentId/unlink": 1,
    },
    label: "unlink document from folder",
    mutations: [UNLINK_MUTATION],
    operation: async () => {
      const linkedList = () =>
        within(pane).getByRole("list", { name: "Linked Containers" });
      const openRowActions = () =>
        interact(() => {
          fireEvent.click(
            within(linkedList()).getByRole("button", {
              name: `Actions for ${folder}`,
            }),
          );
        });
      await waitFor(async () => {
        await openRowActions();
        const detach = within(document.body).getByRole("button", {
          name: "Detach…",
        });
        if (detach.hasAttribute("disabled")) {
          fireEvent.keyDown(document, { key: "Escape" });
        }
        expect(detach.hasAttribute("disabled")).toBe(false);
      });
      await interact(() => {
        fireEvent.click(
          within(document.body).getByRole("button", { name: "Detach…" }),
        );
      });
      await interact(() => {
        fireEvent.click(
          within(
            within(document.body).getByRole("dialog", {
              name: `Detach from ${folder}?`,
            }),
          ).getByRole("button", { name: "Detach" }),
        );
      });
      await waitFor(
        () => {
          expect(
            within(linkedList()).queryByRole("button", {
              name: `Actions for ${folder}`,
            }) === null,
          ).toBe(true);
        },
        { timeout: 15_000 },
      );
      await expectNote(pane, folder, false);
      await expectNote(pane, "/", true);
    },
    total: 2,
  });
  await selectContainerAndWaitForItemTable(pane, "Trash");
  await waitForPaneRuntimeToSettle();
  await selectContainerAndWaitForItemTable(pane, "/");
  // The link and unlink legs share one directory discovery; the link
  // cites no rewraps without listing (the device holds no attachment row
  // for the document) and the unlink re-cites what the link committed.
  // The first write into Trash reads its projection, and the unlink leg
  // signs against the projection the link leg's acknowledgement primed
  // (no sync or document projection). Compact v2 grants, authored KEK
  // citations, and held-directory body `knownCitations` leave 33.7 KB
  // sent and 3.3 KB received; keep about 5% and 10% headroom.
  await measureBudgetedMutation({
    bodyBytes: { request: 35_500, response: 3_600 },
    byRequest: {
      "GET /documents/:documentId/attachments": 0,
      "POST /containers/writer-projections/query": 1,
      "POST /documents/writer-projections/query": 0,
      "POST /documents/:documentId/link": 1,
      "POST /documents/:documentId/sync": 0,
      "POST /documents/:documentId/unlink": 1,
    },
    label: "move document to trash",
    mutations: [LINK_MUTATION, UNLINK_MUTATION],
    operation: async () => {
      const root = await selectContainerAndWaitForItemTable(pane, "/");
      await contextAction(
        within(root).getByRole("button", { name: title }),
        "Move to Trash",
      );
      await expectNote(pane, "/", false);
      await expectNote(pane, "Trash", true);
    },
    total: 4,
  });
  // Subtree interest and read-path policy warmers keep an ungranted folder
  // move to Trash to one policy check, one document projection, the move,
  // and one sync (measured 4, down from 10; body `knownCitations` included).
  await measureFolderMove(pane, {
    bodyBytes: { request: 18_500, response: 17_500 },
    containerProjectionQueries: 0,
    destination: "Trash",
    label: "move folder to trash",
    perform: () =>
      contextAction(getExplorerSidebarItem(pane, folder), "Move to Trash"),
    total: 4,
  });
  // Subtree interest, batched container writer projections, and read-path
  // policy warmers keep restoring the folder to root to 5 calls (down from
  // 11; body `knownCitations` included on both projection queries).
  await measureFolderMove(pane, {
    bodyBytes: { request: 20_500, response: 21_000 },
    containerProjectionQueries: 1,
    destination: "/",
    label: "restore folder from trash",
    perform: () => moveContainer(pane, folder, "/"),
    total: 5,
  });
}, 90_000);
