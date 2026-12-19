import { afterEach, expect, test } from "bun:test";
import { expectNoSecurityIncidents } from "../harness/expectations";
import { type SharedDocument, World } from "../harness/world";
import {
  createTrashWorld,
  expectGone,
  HEAD_READ,
  purged,
  requestsOf,
  shownFolder,
  type TrashWorld,
} from "./trashPurgePlacement.testUtils";

/** What one run of the engine can purge, and two more. */
const ONE_RUN = 28;
const COUNT = ONE_RUN + 2;

let world: World | null = null;
afterEach(() => {
  world?.dispose();
  world = null;
});

/** A Trash with more documents than one run of the engine can purge. */
async function fillTrash(): Promise<
  TrashWorld & { readonly documents: readonly SharedDocument[] }
> {
  world = await World.create();
  const setup = await createTrashWorld(world);
  const documents: SharedDocument[] = [];
  for (let n = 0; n < COUNT; n += 1) {
    documents.push(
      await world.createDocument(setup.alice, setup.trash, `doomed ${n}`),
    );
  }
  return { ...setup, documents };
}

/** What purging `documents` takes: one read and one purge for each. */
const purgesOf = (documents: readonly SharedDocument[]) =>
  documents.flatMap((document) => [HEAD_READ, purged(document)]).sort();

test("emptying a Trash that takes two runs needs one confirmation", async () => {
  const { documents, laptop, trash, world } = await fillTrash();
  const tree = await laptop.tree();
  const done: number[] = [];
  const emptied = await requestsOf(laptop, () =>
    tree.emptyTrash(trash.id, {
      onProgress: ({ completedCount, totalCount }) => {
        expect(totalCount).toBe(COUNT);
        done.push(completedCount);
      },
    }),
  );
  expect(emptied.result).toBe(true);
  expect(done).toEqual([ONE_RUN, COUNT]);
  expect(emptied.requests.sort()).toEqual(purgesOf(documents));
  for (const document of documents) await expectGone(laptop, document);
  expectNoSecurityIncidents(world);
}, 300_000);

test("a connection lost between two runs leaves the rest in the Trash", async () => {
  const { documents, laptop, trash, world } = await fillTrash();
  const tree = await laptop.tree();
  let lost = false;
  laptop.transport.overrideResponses(
    () => lost,
    () => new Response("Unavailable", { status: 503 }),
  );
  const interrupted = await tree.emptyTrash(trash.id, {
    onProgress: () => {
      lost = true;
    },
  });
  expect(interrupted).toBe(false);
  const rest: SharedDocument[] = [];
  for (const document of documents) {
    const localId = await laptop.sdk.documents.findLocalIdByDocumentId(
      document.documentId,
    );
    if (localId === null) continue;
    expect(await shownFolder(laptop, document)).toBe(trash.id);
    rest.push(document);
  }
  expect(rest).toHaveLength(COUNT - ONE_RUN);

  lost = false;
  const finished = await requestsOf(laptop, () => tree.emptyTrash(trash.id));
  expect(finished.result).toBe(true);
  expect(
    finished.requests.filter((request) => request.includes("/purge")).sort(),
  ).toEqual(rest.map(purged).sort());
  for (const document of documents) await expectGone(laptop, document);
  expectNoSecurityIncidents(world);
}, 300_000);
