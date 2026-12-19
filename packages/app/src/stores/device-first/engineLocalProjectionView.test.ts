import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import type {
  ContainerContentsSnapshot,
  ContainerContentsStore,
  EngineClient,
} from "@tearleads/client-sdk";
import { waitFor } from "@testing-library/react";
import { createWasmTestEngineClient } from "../../../test/helpers/wasmTestEngine";
import { createEngineLocalProjectionView } from "./engineLocalProjectionView";

const ORGANIZATION = "11111111-1111-4111-8111-111111111111";
const ROOT = "22222222-2222-4222-8222-222222222222";
const FOLDER = "33333333-3333-4333-8333-333333333333";

const closers: Array<() => unknown> = [];
afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close();
});

function staticContainerStore(): ContainerContentsStore {
  const snapshot: ContainerContentsSnapshot = { nodes: [], ready: true };
  const store: Pick<
    ContainerContentsStore,
    "getSnapshot" | "subscribe" | "updateRuntime"
  > = {
    getSnapshot: () => snapshot,
    subscribe: () => () => undefined,
    updateRuntime: () => undefined,
  };
  return store as ContainerContentsStore;
}

async function openView() {
  const database = new Database(":memory:");
  const client = await createWasmTestEngineClient({ database });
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
  const failOnce = new Set<string>();
  const counted: EngineClient = Object.create(client, {
    dispatch: {
      value: (command: Parameters<EngineClient["dispatch"]>[0]) => {
        reads.push(command.method);
        if (
          command.method === "digestDocuments" &&
          failOnce.delete(command.options?.containerId ?? "")
        ) {
          return Promise.reject(new Error("The read failed"));
        }
        return client.dispatch(command);
      },
    },
  });
  const view = createEngineLocalProjectionView(counted, staticContainerStore());
  const held = (containerId: string) =>
    view.getSnapshot().documentSummariesByContainerId.get(containerId);
  return { client, database, failOnce, held, reads, view };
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
  let published = 0;
  closers.push(
    view.subscribe(() => {
      published += 1;
    }),
  );
  await waitFor(() => expect(held(FOLDER)).toHaveLength(3));
  const rows = held(FOLDER);
  const before = view.getSnapshot().documentFolders;
  expect(published).toBe(1);
  reads.length = 0;

  await saveNote(client, ROOT, 0, "Elsewhere");
  await waitFor(() =>
    expect(view.getSnapshot().documentFolders).not.toBe(before),
  );
  expect(published).toBe(2);
  expect(held(FOLDER)).toBe(rows);
  expect(reads).not.toContain("listAllDocuments");
});

test("a failed read loses no other container's rows", async () => {
  const { client, failOnce, held, view } = await openView();
  await saveNotes(client, ROOT, 2);
  await saveNotes(client, FOLDER, 1);
  failOnce.add(FOLDER);
  view.setActiveContainer(ROOT);
  view.setActiveContainer(FOLDER);
  closers.push(view.subscribe(() => undefined));
  await waitFor(() => expect(failOnce.size).toBe(0));

  // The next change reads both, though only one of them failed and changed.
  await saveNote(client, FOLDER, 1, "Another");
  await waitFor(() => expect(held(FOLDER)).toHaveLength(2));
  expect(held(ROOT)).toHaveLength(2);
});

test("what waits to sync changes the fingerprints and no row", async () => {
  const { client, database, held, view } = await openView();
  await saveNotes(client, FOLDER, 2);
  view.setActiveContainer(FOLDER);
  closers.push(view.subscribe(() => undefined));
  await waitFor(() => expect(held(FOLDER)).toHaveLength(2));
  const rows = held(FOLDER);
  const before = view.getSnapshot().documentFolders?.get(FOLDER);

  database.run("UPDATE document_history_updates SET update_id = NULL");
  // Invalidates the slice, and changes no document.
  await client.dispatch({
    method: "upsertContainer",
    params: {
      displayName: "Renamed folder",
      effectiveAccessLevel: "admin",
      id: FOLDER,
      organizationId: ORGANIZATION,
      parentId: ROOT,
    },
  });
  await waitFor(() =>
    expect(view.getSnapshot().documentFolders?.get(FOLDER)?.sync).not.toBe(
      before?.sync,
    ),
  );
  expect(view.getSnapshot().documentFolders?.get(FOLDER)?.content).toBe(
    before?.content,
  );
  expect(held(FOLDER)).toBe(rows);
});
