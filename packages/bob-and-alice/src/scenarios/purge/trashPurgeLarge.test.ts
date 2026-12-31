import { afterEach, expect, test } from "bun:test";
import { expectNoSecurityIncidents } from "../../harness/expectations";
import { type SharedDocument, World } from "../../harness/world";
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
const ONE_RUN = 9;
const COUNT = ONE_RUN + 2;

let world: World | null = null;
afterEach(() => {
  world?.dispose();
  world = null;
});

/** A Trash with more documents than one run of the engine can purge. */
async function fillTrash(
  count = COUNT,
): Promise<TrashWorld & { readonly documents: readonly SharedDocument[] }> {
  world = await World.create();
  const setup = await createTrashWorld(world);
  const documents: SharedDocument[] = [];
  for (let n = 0; n < count; n += 1) {
    documents.push(
      await world.createDocument(setup.alice, setup.trash, `doomed ${n}`),
    );
  }
  return { ...setup, documents };
}

/** What purging `documents` takes: one read and one purge for each. */
const purgesOf = (documents: readonly SharedDocument[]) =>
  documents.flatMap((document) => [HEAD_READ, purged(document)]).sort();

/** Which of `documents` this device still holds. Each must be in the Trash. */
async function leftInTrash(
  { laptop, trash }: TrashWorld,
  documents: readonly SharedDocument[],
): Promise<SharedDocument[]> {
  const left: SharedDocument[] = [];
  for (const document of documents) {
    const localId = await laptop.sdk.documents.findLocalIdByDocumentId(
      document.documentId,
    );
    if (localId === null) continue;
    expect(await shownFolder(laptop, document)).toBe(trash.id);
    left.push(document);
  }
  return left;
}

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

test("what the user does during a deletion gets its turn between two runs", async () => {
  const { documents, home, laptop, trash, world } = await fillTrash(
    3 * ONE_RUN + 2,
  );
  const tree = await laptop.tree();
  const ended: string[] = [];
  const note = (name: string) => () => ended.push(name);
  let others: Promise<unknown> | null = null;
  laptop.transport.rewriteRequests(
    ({ path }) => path.endsWith("/purge"),
    (body) => {
      others ??= Promise.all([
        tree.renameContainer(home.id, "Renamed").then(note("rename")),
        laptop.sdk.organizations.createGroup("Meanwhile").then(note("group")),
      ]);
      return body;
    },
  );
  const emptied = await tree.emptyTrash(trash.id, { onProgress: note("run") });
  ended.push("deletion");
  await others;
  expect(emptied).toBe(true);
  // The name is stored here at once. The group needs the server several times,
  // and each time waits only for the run that is under way.
  expect(ended[0]).toBe("rename");
  expect(ended.filter((name) => name === "run")).toHaveLength(4);
  expect(ended.indexOf("group")).toBeLessThan(ended.lastIndexOf("run"));
  for (const document of documents) await expectGone(laptop, document);
  expectNoSecurityIncidents(world);
}, 300_000);

test("Stop lets the run under way finish, counts it and leaves the rest in the Trash", async () => {
  const setup = await fillTrash();
  const { documents, laptop, trash, world } = setup;
  const tree = await laptop.tree();
  const stop = new AbortController();
  laptop.transport.rewriteRequests(
    ({ path }) => path.endsWith("/purge"),
    (body) => {
      stop.abort();
      return body;
    },
  );
  const progress: unknown[] = [];
  const stopped = await requestsOf(laptop, () =>
    tree.emptyTrash(trash.id, {
      onProgress: (next) => progress.push(next),
      signal: stop.signal,
    }),
  );
  expect(stopped.result).toBe(false);
  expect(progress).toEqual([
    { completedCount: ONE_RUN, failedCount: 0, totalCount: COUNT },
  ]);
  const rest = await leftInTrash(setup, documents);
  expect(rest).toHaveLength(COUNT - ONE_RUN);
  // The server deleted exactly what is gone here.
  const gone = documents.filter((document) => !rest.includes(document));
  expect(stopped.requests.sort()).toEqual(purgesOf(gone));
  expectNoSecurityIncidents(world);
}, 300_000);

test("a connection lost between two runs leaves the rest in the Trash", async () => {
  const setup = await fillTrash();
  const { documents, laptop, trash, world } = setup;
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
  const rest = await leftInTrash(setup, documents);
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
