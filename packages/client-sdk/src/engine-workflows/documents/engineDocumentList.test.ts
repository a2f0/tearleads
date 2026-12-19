import { expect, test } from "bun:test";
import type {
  EngineClient,
  EngineClientCommand,
  EngineClientCommandResult,
} from "../../engine";
import {
  createEngineDocumentList,
  listEngineAllDocuments,
} from "./engineDocumentList";

const ENGINE_PAGE_LIMIT = 2_000;

type HeldDocument = Extract<
  EngineClientCommandResult,
  { readonly kind: "allDocuments" }
>["result"]["documents"][number];

function note(localId: string, minute: number, title = localId): HeldDocument {
  const time = new Date(Date.UTC(2026, 0, 1, 0, minute)).toISOString();
  return {
    documentId: null,
    documentKind: "note",
    localId,
    title,
    updatedAt: time,
  };
}

function notes(count: number): HeldDocument[] {
  return Array.from({ length: count }, (_, index) =>
    note(`note-${String(index).padStart(5, "0")}`, index),
  );
}

/** Answers as the engine does: at most 2,000 rows at once, newest first. */
function holding(initial: readonly HeldDocument[]) {
  const documents = new Map(initial.map((row) => [row.localId, row]));
  const commands: EngineClientCommand[] = [];
  let afterDigest: () => void = () => undefined;
  let afterPage: () => void = () => undefined;
  const shardOf = (row: HeldDocument) => row.localId.slice(-2);
  const digests = (rows: Iterable<HeldDocument>) =>
    Array.from(Map.groupBy(rows, shardOf), ([shard, held]) => ({
      content: JSON.stringify(
        held.toSorted((left, right) => (left.localId < right.localId ? -1 : 1)),
      ),
      documentCount: held.length,
      shard,
    }));
  const dispatch = async (
    command: EngineClientCommand,
  ): Promise<EngineClientCommandResult> => {
    commands.push(command);
    if (command.method === "digestDocuments") {
      const shards = digests(documents.values());
      afterDigest();
      return { kind: "documentDigests", shards };
    }
    if (command.method !== "listAllDocuments") {
      throw new Error(`Unexpected command ${command.method}`);
    }
    const { limit = 200, offset = 0, shards } = command.options ?? {};
    expect(limit).toBeLessThanOrEqual(ENGINE_PAGE_LIMIT);
    const matching = Array.from(documents.values())
      .filter((row) => !shards || shards.includes(shardOf(row)))
      .sort(
        (left, right) =>
          right.updatedAt.localeCompare(left.updatedAt, "en") ||
          left.localId.localeCompare(right.localId, "en"),
      );
    const result = {
      documents: matching.slice(offset, offset + limit),
      shards: shards ? digests(matching) : [],
      totalCount: matching.length,
    };
    afterPage();
    return { kind: "allDocuments", result };
  };
  return {
    client: { dispatch } as Pick<EngineClient, "dispatch"> as EngineClient,
    /** The commands since the last call. */
    commands: () => commands.splice(0),
    documents,
    onDigest(listener: () => void) {
      afterDigest = listener;
    },
    onPage(listener: () => void) {
      afterPage = listener;
    },
  };
}

const ids = (rows: ReadonlyArray<{ readonly id: string }>) =>
  rows.map((row) => row.id);

test("every document is listed, newest first, however many there are", async () => {
  const held = notes(4_500);
  const engine = holding(held);
  expect(ids(await listEngineAllDocuments(engine.client))).toEqual(
    held.map((row) => row.localId).reverse(),
  );
});

test("a listing that fits one page takes one command", async () => {
  const engine = holding(notes(ENGINE_PAGE_LIMIT));
  expect(await listEngineAllDocuments(engine.client)).toHaveLength(2_000);
  expect(engine.commands()).toHaveLength(1);
});

test("a caller that states a limit gets that page", async () => {
  const engine = holding(notes(300));
  const page = await listEngineAllDocuments(engine.client, {
    limit: 2,
    offset: 1,
  });
  expect(ids(page)).toEqual(["note-00298", "note-00297"]);
  expect(engine.commands()).toHaveLength(1);
});

// The oldest document becomes the newest after each page: paging by position
// has passed the front by then, and never reaches it.
test("a document that is saved between two pages is still listed", async () => {
  const held = notes(6_000);
  const engine = holding(held);
  let minute = 10_000;
  let saved = 0;
  engine.onPage(() => {
    const row = held[saved];
    if (!row) throw new Error("Expected a document to save.");
    engine.documents.set(row.localId, note(row.localId, minute, "Saved"));
    minute += 1;
    saved += 1;
  });
  const listed = ids(await listEngineAllDocuments(engine.client));
  expect(saved).toBeGreaterThan(2);
  expect(listed).toHaveLength(6_000);
  expect(new Set(listed).size).toBe(6_000);
});

test("documents that arrive after the count still fit the page", async () => {
  const engine = holding(notes(6_000));
  let arrived = 0;
  engine.onPage(() => {
    arrived += 1;
    for (let index = 0; index < 100; index += 1) {
      const id = `new-${arrived}-${String(index).padStart(2, "0")}`;
      engine.documents.set(id, note(id, 10_000));
    }
  });
  await listEngineAllDocuments(engine.client);
  const offsets = engine
    .commands()
    .flatMap((command) =>
      command.method === "listAllDocuments" ? [command.options?.offset] : [],
    );
  expect(offsets.filter((offset) => offset)).toEqual([]);
});

test("a page names no more shards than SQLite takes", async () => {
  const engine = holding(
    Array.from({ length: 2_500 }, (_, index) =>
      note(`note-${String.fromCodePoint(0x4e00 + index)}`, index),
    ),
  );
  expect(await listEngineAllDocuments(engine.client)).toHaveLength(2_500);
  for (const command of engine.commands()) {
    if (command.method !== "listAllDocuments") continue;
    expect(command.options?.shards?.length ?? 0).toBeLessThanOrEqual(400);
  }
});

test("documents that share one shard are listed past the first page", async () => {
  const held = Array.from({ length: 4_100 }, (_, index) =>
    note(`${index}-same`, index),
  );
  const engine = holding(held);
  expect(await listEngineAllDocuments(engine.client)).toHaveLength(4_100);

  // The oldest one becomes the newest after the first page of the shard.
  let pages = 0;
  engine.onPage(() => {
    pages += 1;
    if (pages === 2) engine.documents.set("0-same", note("0-same", 10_000));
  });
  const listed = ids(await listEngineAllDocuments(engine.client));
  expect(listed).toHaveLength(4_100);
  expect(listed[0]).toBe("0-same");

  // As many come behind the place that is read next as move away from there.
  pages = 0;
  engine.onPage(() => {
    pages += 1;
    if (pages !== 2) return;
    engine.documents.set("1-same", note("1-same", 20_000));
    engine.documents.set("old-same", note("old-same", 0));
  });
  const swapped = ids(await listEngineAllDocuments(engine.client));
  expect(swapped).toHaveLength(4_101);
  expect(new Set(swapped).size).toBe(4_101);

  // A list that cannot be complete is an error, not a shorter list.
  engine.onPage(() => {
    pages += 1;
    const id = `${pages}-same`;
    engine.documents.set(id, note(id, 30_000 + pages));
  });
  await expect(listEngineAllDocuments(engine.client)).rejects.toThrow(
    "kept changing",
  );
});

test("an open list reads again only what changed", async () => {
  const engine = holding(notes(5_000));
  const list = createEngineDocumentList(engine.client);
  const first = await list.read();
  expect(first).toHaveLength(5_000);

  engine.commands();
  expect(await list.read()).toBe(first);
  expect(engine.commands().map((command) => command.method)).toEqual([
    "digestDocuments",
  ]);

  // The oldest one, far outside the newest rows.
  engine.documents.set("note-00007", note("note-00007", 7, "Renamed"));
  const renamed = await list.read();
  expect(renamed).toHaveLength(5_000);
  expect(renamed.find((row) => row.id === "note-00007")?.title).toBe("Renamed");
  expect(engine.commands()).toEqual([
    { method: "digestDocuments", options: {} },
    {
      method: "listAllDocuments",
      options: { limit: 2_000, offset: 0, shards: ["07"] },
    },
  ]);

  engine.documents.set("note-new", note("note-new", 9_000));
  engine.documents.delete("note-00008");
  const changed = ids(await list.read());
  expect(changed).toHaveLength(5_000);
  expect(changed[0]).toBe("note-new");
  expect(changed).not.toContain("note-00008");

  engine.documents.clear();
  expect(await list.read()).toEqual([]);
});

test("a change that is undone after a read does not stay", async () => {
  const before = note("note-00007", 7);
  const engine = holding([before, note("note-00008", 8)]);
  const list = createEngineDocumentList(engine.client);
  const title = async () =>
    (await list.read()).find((row) => row.id === before.localId)?.title;
  // Comes between the fingerprints and the rows that they announce.
  engine.onDigest(() =>
    engine.documents.set(before.localId, { ...before, title: "Renamed" }),
  );
  expect(await title()).toBe("Renamed");
  engine.onDigest(() => undefined);
  engine.documents.set(before.localId, before);
  expect(await title()).toBe(before.title);
});

test("a shard that changes between its pages is read again", async () => {
  const held = Array.from({ length: 2_100 }, (_, index) =>
    note(`${index}-same`, index),
  );
  const engine = holding(held);
  const list = createEngineDocumentList(engine.client);
  let pages = 0;
  engine.onPage(() => {
    pages += 1;
    if (pages !== 1) return;
    engine.documents.set("2099-same", note("2099-same", 2_099, "Renamed"));
  });
  expect((await list.read()).map(({ title }) => title)).toContain("Renamed");
  engine.commands();
  await list.read();
  expect(engine.commands()).toHaveLength(1);
});

test("an aborted listing asks for nothing more", async () => {
  const engine = holding(notes(3));
  const listing = listEngineAllDocuments(
    engine.client,
    {},
    AbortSignal.abort(new Error("Stopped")),
  );
  await expect(listing).rejects.toThrow("Stopped");
  expect(engine.commands()).toEqual([]);

  // Between the pages of one shard.
  for (let index = 0; index < 4_100; index += 1) {
    engine.documents.set(`${index}-same`, note(`${index}-same`, index));
  }
  const abort = new AbortController();
  let pages = 0;
  engine.onPage(() => {
    pages += 1;
    if (pages === 2) abort.abort(new Error("Stopped"));
  });
  await expect(
    listEngineAllDocuments(engine.client, {}, abort.signal),
  ).rejects.toThrow("Stopped");
  expect(pages).toBe(2);
});

test("calls during a read share the one that follows it", async () => {
  const engine = holding(notes(3));
  const list = createEngineDocumentList(engine.client);
  const waiting: ReturnType<typeof list.read>[] = [];
  engine.onPage(() => {
    if (waiting.length > 0) return;
    engine.documents.set("late", note("late", 9));
    waiting.push(list.read(), list.read(), list.read());
  });
  expect(await list.read()).toHaveLength(3);
  const [first, ...others] = await Promise.all(waiting);
  expect(first).toHaveLength(4);
  expect(others.map((rows) => rows === first)).toEqual([true, true]);
  expect(
    engine.commands().filter(({ method }) => method === "digestDocuments"),
  ).toHaveLength(2);
});

test("a failed read keeps what the list held, and the next one catches up", async () => {
  const engine = holding(notes(10));
  const list = createEngineDocumentList(engine.client);
  await list.read();
  engine.documents.set("note-00003", note("note-00003", 3, "Renamed"));
  engine.onPage(() => {
    throw new Error("The engine is busy.");
  });
  await expect(list.read()).rejects.toThrow("The engine is busy.");
  engine.onPage(() => undefined);
  const rows = await list.read();
  expect(rows).toHaveLength(10);
  expect(rows.find((row) => row.id === "note-00003")?.title).toBe("Renamed");
});
