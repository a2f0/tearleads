import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import type {
  ContainerContentsSnapshot,
  ContainerContentsStore,
  EngineClient,
} from "@tearleads/client-sdk";
import { waitFor } from "@testing-library/react";
import { createWasmTestEngineClient } from "../../../test/helpers/wasmTestEngine";
import { subscribeToDocumentSummaryDirectory } from "../documents/documentSummarySubscriptions";
import { createEngineLocalProjectionView } from "./engineLocalProjectionView";

const ORGANIZATION = "11111111-1111-4111-8111-111111111111";
const ROOT = "22222222-2222-4222-8222-222222222222";
const FOLDER = "33333333-3333-4333-8333-333333333333";

const closers: Array<() => unknown> = [];
afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close();
});

const READY: ContainerContentsSnapshot = { nodes: [], ready: true };

/** A store that never tells of a change. */
function silentContainerStore(getSnapshot = () => READY) {
  const store: Pick<
    ContainerContentsStore,
    "getSnapshot" | "subscribe" | "updateRuntime"
  > = {
    getSnapshot,
    subscribe: () => () => undefined,
    updateRuntime: () => undefined,
  };
  return store as ContainerContentsStore;
}

async function openView() {
  const client = await createWasmTestEngineClient({
    database: new Database(":memory:"),
  });
  closers.push(() => client.close());
  for (const [id, parentId] of [
    [ROOT, undefined],
    [FOLDER, ROOT],
  ] as const) {
    await client.dispatch({
      method: "upsertContainer",
      params: {
        displayName: id,
        effectiveAccessLevel: "admin",
        id,
        organizationId: ORGANIZATION,
        ...(parentId ? { parentId } : { rootLaneMember: true }),
      },
    });
  }
  const reads: string[] = [];
  const failing = new Set<string>();
  const counted: EngineClient = Object.create(client, {
    dispatch: {
      value: (command: Parameters<EngineClient["dispatch"]>[0]) => {
        reads.push(command.method);
        if (
          command.method === "digestDocuments" &&
          failing.has(command.options?.containerId ?? "")
        ) {
          reads.push("failed");
          return Promise.reject(new Error("The read failed"));
        }
        return client.dispatch(command);
      },
    },
  });
  const view = createEngineLocalProjectionView(counted, silentContainerStore());
  // Has the engine report a change, though no document changed.
  const reportChange = (displayName: string) =>
    client.dispatch({
      method: "upsertContainer",
      params: {
        displayName,
        effectiveAccessLevel: "admin",
        id: FOLDER,
        organizationId: ORGANIZATION,
        parentId: ROOT,
      },
    });
  const held = (containerId: string) =>
    view.getSnapshot().documentSummariesByContainerId.get(containerId);
  return { client, failing, held, reads, reportChange, view };
}

async function saveNotes(
  client: EngineClient,
  container: string,
  count: number,
) {
  for (let index = 0; index < count; index += 1) {
    await saveNote(client, container, index, `Note ${index}`);
  }
}

function saveNote(
  client: EngineClient,
  containerId: string,
  index: number,
  text: string,
) {
  return client.dispatch({
    method: "saveDocument",
    params: {
      containerId,
      documentKind: "note",
      localId: `${containerId}-${String(index).padStart(4, "0")}`,
      organizationId: ORGANIZATION,
      text,
    },
  });
}

test("the active container's documents are all held, and no other's", async () => {
  const { client, held, view } = await openView();
  await saveNotes(client, FOLDER, 230);
  await saveNotes(client, ROOT, 3);
  view.setActiveContainer(FOLDER);
  closers.push(view.subscribe(() => undefined));

  await waitFor(() => expect(held(FOLDER)).toHaveLength(230));
  expect(held(ROOT)).toBeUndefined();
  const folders = view.getSnapshot().documentFolders;
  expect(folders?.get(FOLDER)?.documentCount).toBe(230);
  expect(folders?.get(ROOT)?.documentCount).toBe(3);

  // The oldest one is renamed, far outside the newest 200.
  await saveNote(client, FOLDER, 0, "Renamed");
  await waitFor(() =>
    expect(held(FOLDER)?.some((row) => row.title === "Renamed")).toBe(true),
  );
  expect(held(FOLDER)).toHaveLength(230);
});

test("a change elsewhere leaves the rows alone and is published once", async () => {
  const { client, held, reads, view } = await openView();
  await saveNotes(client, FOLDER, 3);
  view.setActiveContainer(FOLDER);
  const published = new Set<unknown>();
  closers.push(view.subscribe(() => published.add(view.getSnapshot())));
  await waitFor(() => expect(held(FOLDER)).toHaveLength(3));
  const rows = held(FOLDER);
  const before = view.getSnapshot().documentFolders;
  expect(published.size).toBe(1);
  reads.length = 0;

  await saveNote(client, ROOT, 0, "Elsewhere");
  await waitFor(() =>
    expect(view.getSnapshot().documentFolders).not.toBe(before),
  );
  expect(published.size).toBe(2);
  expect(held(FOLDER)).toBe(rows);
  expect(reads).not.toContain("listAllDocuments");
});

test("a view shows containers that loaded before anyone followed it", async () => {
  const { client } = await openView();
  let loaded: ContainerContentsSnapshot = { nodes: [], ready: false };
  const view = createEngineLocalProjectionView(
    client,
    silentContainerStore(() => loaded),
  );
  loaded = READY;
  const seen: boolean[] = [];
  closers.push(view.subscribe(() => seen.push(view.getSnapshot().ready)));
  // Not while it subscribes.
  expect(seen).toEqual([]);
  await waitFor(() => expect(seen).toContain(true));
  expect(seen).not.toContain(false);
});

test("only the containers that were active last keep their rows", async () => {
  const { client, held, reads, reportChange, view } = await openView();
  await saveNotes(client, FOLDER, 2);
  view.setActiveContainer(FOLDER);
  closers.push(view.subscribe(() => undefined));
  for (const id of ["second", "third", "fourth"]) view.setActiveContainer(id);
  await waitFor(() => expect(held("fourth")).toEqual([]));
  expect(held(FOLDER)).toHaveLength(2);

  // Active again, so the second one is the oldest now.
  view.setActiveContainer(FOLDER);
  view.setActiveContainer("fifth");
  await waitFor(() => expect(held("fifth")).toEqual([]));
  await waitFor(() => expect(held("second")).toBeUndefined());
  expect(held(FOLDER)).toHaveLength(2);

  // The third one comes back before the pass that lets it go.
  view.setActiveContainer("sixth");
  view.setActiveContainer("third");
  expect(held("third")).toEqual([]);
  await waitFor(() => expect(held("sixth")).toEqual([]));
  await waitFor(() => expect(held("fourth")).toBeUndefined());
  expect(held("third")).toEqual([]);

  reads.length = 0;
  await reportChange("Renamed folder");
  await waitFor(() =>
    expect(reads.filter((method) => method === "digestDocuments")).toHaveLength(
      4,
    ),
  );
});

test("a failed read holds back only its own container", async () => {
  const { client, failing, held, reads, reportChange, view } = await openView();
  await saveNotes(client, ROOT, 2);
  await saveNotes(client, FOLDER, 1);
  failing.add(FOLDER);
  view.setActiveContainer(ROOT);
  view.setActiveContainer(FOLDER);
  closers.push(view.subscribe(() => undefined));
  // The container that can be read does not wait for the other one.
  await waitFor(() => expect(held(ROOT)).toHaveLength(2));
  expect(held(FOLDER)).toBeUndefined();
  failing.clear();
  // Whoever opens it again does not have to wait for a change.
  view.setActiveContainer(FOLDER);
  await waitFor(() => expect(held(FOLDER)).toHaveLength(1));
  await saveNote(client, FOLDER, 1, "Another");
  await waitFor(() => expect(held(FOLDER)).toHaveLength(2));

  // The next pass reads what could not be read.
  failing.add(FOLDER);
  reads.length = 0;
  await saveNote(client, FOLDER, 2, "One more");
  await waitFor(() => expect(reads).toContain("failed"));
  expect(held(FOLDER)).toHaveLength(2);
  failing.clear();
  await reportChange("Renamed folder");
  await waitFor(() => expect(held(FOLDER)).toHaveLength(3));
});

test("a list whose read failed reads again at the engine's next change", async () => {
  const { client, reportChange, view } = await openView();
  await saveNotes(client, FOLDER, 1);
  closers.push(view.subscribe(() => undefined));
  await waitFor(() => expect(view.getSnapshot().documentFolders?.size).toBe(1));
  let fails = true;
  let errors = 0;
  const loaded: unknown[] = [];
  closers.push(
    subscribeToDocumentSummaryDirectory({
      isCurrent: () => true,
      load: () =>
        fails
          ? Promise.reject(new Error("The read failed"))
          : Promise.resolve([]),
      onError: () => {
        errors += 1;
      },
      onLoaded: (rows) => loaded.push(rows),
      onPersisted: () => undefined,
      subscribePersisted: () => () => undefined,
      view,
    }),
  );
  await waitFor(() => expect(errors).toBe(1));
  fails = false;
  const before = view.getSnapshot();
  await reportChange("Renamed folder");
  await waitFor(() => expect(loaded).toHaveLength(1));
  expect(view.getSnapshot()).toBe(before);
});
