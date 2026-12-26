import { afterEach, describe, expect, test } from "bun:test";
import type { UserSystemContainer } from "@tearleads/app-domain/stores/systemContainers";
import type {
  ContainerNode,
  DocumentSearchInput,
  DocumentSearchResult,
} from "@tearleads/client-sdk";
import { act, fireEvent, waitFor } from "@testing-library/react";
import {
  createDeferred,
  createSpyCleanup,
  type Deferred,
  makeSearchContainerNode,
  renderWithSearchProviders,
  setupMockSearchRuntime,
} from "../../../../test/helpers/search/searchTestHarness";
import { useSearchModel } from "./useSearchModel";
import { useSearchScopeState } from "./useSearchScopeState";

const spies = createSpyCleanup({ resetHistory: true });

afterEach(() => spies.reset());

const USER_SYSTEM_CONTAINERS: ReadonlyArray<UserSystemContainer> = [
  {
    icon: "theme:address-book",
    kind: "contacts",
    name: "Contacts",
    provisionedAtOrganizationCreation: false,
    systemSlot: "contacts-slot",
  },
  {
    icon: "theme:trash",
    kind: "trash",
    name: "Trash",
    provisionedAtOrganizationCreation: true,
    systemSlot: "trash-slot",
  },
];

function setupSearchMocks(options: {
  readonly containersReady: boolean;
  readonly nodes: ReadonlyArray<ContainerNode>;
  readonly searchDocuments: (
    input: DocumentSearchInput,
  ) => Promise<DocumentSearchResult>;
}) {
  return setupMockSearchRuntime(spies, {
    containersReady: options.containersReady,
    nodes: options.nodes,
    searchDocuments: options.searchDocuments,
    userSystemContainers: USER_SYSTEM_CONTAINERS,
  });
}

describe("useSearchModel, useSearchScopeState, and useSearchIndexBackfill", () => {
  test("preserves explicit folder scope before containerStore hydrates and hides hidden system containers", async () => {
    const calls: DocumentSearchInput[] = [];
    setupSearchMocks({
      containersReady: false,
      nodes: [
        makeSearchContainerNode({ id: "root", name: "Home", parentId: null }),
        makeSearchContainerNode({
          id: "contacts",
          name: "Contacts",
          parentId: "root",
          systemSlot: "contacts-slot",
        }),
        makeSearchContainerNode({
          id: "roster",
          name: "Roster Profiles",
          parentId: "root",
          systemSlot: "roster-profiles-slot",
        }),
        makeSearchContainerNode({
          id: "unhydrated-parent",
          metadataReady: false,
          name: "Pending",
          parentId: "root",
        }),
        makeSearchContainerNode({
          id: "child-of-unhydrated",
          name: "Hidden Child",
          parentId: "unhydrated-parent",
        }),
      ],
      searchDocuments: async (input) => {
        calls.push(input);
        return { rows: [], totalCount: 0, unhydratedDocumentCount: 0 };
      },
    });

    function Probe() {
      const scope = useSearchScopeState();
      useSearchModel({ limit: 50, offset: 0, scope });
      return (
        <div>
          <button onClick={() => scope.setScopeKind("folder")} type="button">
            Reclick Folder Scope
          </button>
          <div
            data-folder-ids={scope.folderOptions.map((o) => o.id).join(",")}
            data-scope={JSON.stringify(scope.searchScope)}
            data-testid="probe"
          />
        </div>
      );
    }

    const view = renderWithSearchProviders(<Probe />, {
      initialPath: "/app/search/containers/folder-work",
    });

    const probe = view.getByTestId("probe");
    // Before containerStore hydrates, folder scope stays pinned (never downgrades
    // to global) and recursive search waits for containersReady so Trash is known.
    expect(JSON.parse(probe.getAttribute("data-scope") ?? "{}")).toEqual({
      containerId: "folder-work",
      includeSubfolders: true,
      kind: "folder",
      trashContainerIds: [],
    });
    expect(calls).toEqual([]);
    // Clicking the already-active folder scope button must not jump folders.
    fireEvent.click(view.getByRole("button", { name: "Reclick Folder Scope" }));
    expect(JSON.parse(probe.getAttribute("data-scope") ?? "{}")).toEqual({
      containerId: "folder-work",
      includeSubfolders: true,
      kind: "folder",
      trashContainerIds: [],
    });
    // Roster Profiles and child-of-unhydrated must never appear in folderOptions.
    expect(probe.getAttribute("data-folder-ids")).toBe("contacts,root");
  });

  test("reconciles missing selected folder back to global once containersReady is true", async () => {
    const calls: DocumentSearchInput[] = [];
    setupSearchMocks({
      containersReady: true,
      nodes: [
        makeSearchContainerNode({ id: "root", name: "Home", parentId: null }),
        makeSearchContainerNode({
          id: "trash",
          name: "Trash",
          parentId: "root",
          systemSlot: "trash-slot",
        }),
        makeSearchContainerNode({
          id: "trash-dup",
          name: "Trash",
          parentId: "root",
          systemSlot: "trash-slot",
        }),
        makeSearchContainerNode({
          icon: "theme:trash",
          id: "spoofed-system",
          name: "Hidden System",
          parentId: "root",
          systemSlot: "roster-profiles-slot",
        }),
      ],
      searchDocuments: async (input) => {
        calls.push(input);
        return { rows: [], totalCount: 0, unhydratedDocumentCount: 0 };
      },
    });

    function Probe() {
      const scope = useSearchScopeState();
      useSearchModel({ limit: 50, offset: 0, scope });
      return (
        <div
          data-scope={JSON.stringify(scope.searchScope)}
          data-testid="probe"
        />
      );
    }

    const view = renderWithSearchProviders(<Probe />, {
      initialPath: "/app/search/containers/deleted-folder",
    });

    await waitFor(() => {
      expect(
        JSON.parse(
          view.getByTestId("probe").getAttribute("data-scope") ?? "{}",
        ),
      ).toEqual({
        includeTrash: false,
        kind: "global",
        trashContainerIds: ["trash", "trash-dup"],
      });
    });
    expect(
      calls.some(
        (call) =>
          call.scope.kind === "global" &&
          call.visibleSystemSlots?.includes("contacts-slot"),
      ),
    ).toBe(true);
  });

  test("synchronously clears on empty query so superseded in-flight searches and post-unmount callbacks cannot overwrite state", async () => {
    const pendingSearches: Array<Deferred<DocumentSearchResult>> = [];
    const { loggedErrors } = setupSearchMocks({
      containersReady: true,
      nodes: [makeSearchContainerNode({ id: "root", name: "Home" })],
      searchDocuments: (input) => {
        if (input.query === "") {
          return Promise.resolve({
            rows: [],
            totalCount: 0,
            unhydratedDocumentCount: 0,
          });
        }
        const deferred = createDeferred<DocumentSearchResult>();
        pendingSearches.push(deferred);
        return deferred.promise;
      },
    });

    function Probe() {
      const scope = useSearchScopeState();
      const model = useSearchModel({ limit: 50, offset: 0, scope });
      return (
        <div>
          <input
            aria-label="query"
            onChange={(event) => model.setQuery(event.target.value)}
            value={model.query}
          />
          <output data-testid="status">{model.queryState.status}</output>
          <output data-testid="count">
            {model.queryState.status === "ready"
              ? model.queryState.totalCount
              : -1}
          </output>
        </div>
      );
    }

    const view = renderWithSearchProviders(<Probe />);
    fireEvent.change(view.getByLabelText("query"), {
      target: { value: "budget" },
    });

    await waitFor(() => {
      expect(pendingSearches.length).toBe(1);
    });
    expect(view.getByTestId("status").textContent).toBe("searching");

    // Clearing the query synchronously returns to idle; late resolution of the
    // superseded in-flight search must be ignored.
    fireEvent.change(view.getByLabelText("query"), { target: { value: "" } });
    expect(view.getByTestId("status").textContent).toBe("idle");

    await act(async () => {
      pendingSearches[0]?.resolve({
        rows: [],
        totalCount: 99,
        unhydratedDocumentCount: 0,
      });
      await Promise.resolve();
    });
    expect(view.getByTestId("status").textContent).toBe("idle");
    expect(view.getByTestId("count").textContent).toBe("-1");

    // Start another query and unmount before it rejects: error must not log.
    fireEvent.change(view.getByLabelText("query"), {
      target: { value: "invoice" },
    });
    await waitFor(() => {
      expect(pendingSearches.length).toBe(2);
    });
    view.unmount();

    await act(async () => {
      pendingSearches[1]?.reject(new Error("late failure after unmount"));
      await Promise.resolve();
    });
    expect(loggedErrors).toEqual([]);
  });
});
