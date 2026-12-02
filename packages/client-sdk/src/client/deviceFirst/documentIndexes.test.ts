import { describe, expect, test } from "bun:test";
import {
  createDocumentIndexes,
  type DocumentIndexesHost,
  type DocumentIndexName,
  type DocumentIndexPassResult,
} from "./documentIndexes";

interface FakePass {
  readonly name: DocumentIndexName;
  readonly onProgress:
    | ((progress: { indexedCount: number; totalCount: number }) => void)
    | undefined;
  readonly reject: (error: unknown) => void;
  readonly resolve: (result: DocumentIndexPassResult) => void;
  readonly signal: AbortSignal;
}

function createFakeHost(options: { ready?: boolean } = {}) {
  let ready = options.ready ?? true;
  const passes: FakePass[] = [];
  const documentListeners = new Set<() => void>();
  const runtimeListeners = new Set<() => void>();
  const loggedErrors: Array<{ error: unknown; message: string }> = [];
  const host: DocumentIndexesHost = {
    canIndex: () => ready,
    logError: (message, error) => {
      loggedErrors.push({ error, message });
    },
    runPass: (name, { onProgress, signal }) =>
      new Promise<DocumentIndexPassResult>((resolve, reject) => {
        passes.push({ name, onProgress, reject, resolve, signal });
      }),
    subscribeToDocumentChanges: (listener) => {
      documentListeners.add(listener);
      return () => documentListeners.delete(listener);
    },
    subscribeToRuntime: (listener) => {
      runtimeListeners.add(listener);
      return () => runtimeListeners.delete(listener);
    },
  };
  return {
    documentListeners,
    emitDocumentChange: () => {
      for (const listener of documentListeners) listener();
    },
    host,
    loggedErrors,
    passes,
    runtimeListeners,
    setReady: (next: boolean) => {
      ready = next;
      for (const listener of runtimeListeners) listener();
    },
  };
}

/** Lets microtask-scheduled passes start and their settlements apply. */
async function settle(): Promise<void> {
  for (let i = 0; i < 5; i += 1) await Promise.resolve();
}

function result(
  indexedCount: number,
  indexedThisRun: number,
  totalCount = indexedCount,
): DocumentIndexPassResult {
  return { aborted: false, indexedCount, indexedThisRun, totalCount };
}

describe("createDocumentIndexes", () => {
  test("runs nothing until retained, then one initial pass per index with progress", async () => {
    const fake = createFakeHost();
    const { indexes } = createDocumentIndexes(fake.host);
    await settle();
    expect(fake.passes).toHaveLength(0);

    indexes.retain();
    await settle();
    expect(fake.passes.map((pass) => pass.name)).toEqual([
      "search",
      "calendar",
    ]);
    const [search, calendar] = fake.passes;

    const notifications: string[] = [];
    indexes.subscribe(() => {
      notifications.push(indexes.getSnapshot().search.state.status);
    });
    search?.onProgress?.({ indexedCount: 2, totalCount: 10 });
    expect(indexes.getSnapshot().search).toEqual({
      revision: 0,
      state: { indexedCount: 2, status: "indexing", totalCount: 10 },
    });

    search?.resolve(result(10, 8));
    calendar?.resolve(result(0, 0));
    await settle();
    // The first pass advances the revision even when it indexed nothing.
    expect(indexes.getSnapshot()).toEqual({
      calendar: {
        revision: 1,
        state: { indexedCount: 0, status: "ready", totalCount: 0 },
      },
      search: {
        revision: 1,
        state: { indexedCount: 10, status: "ready", totalCount: 10 },
      },
    });
    expect(notifications).toEqual(["indexing", "ready", "ready"]);
  });

  test("waits for the database and starts when the runtime reports it ready", async () => {
    const fake = createFakeHost({ ready: false });
    const { indexes } = createDocumentIndexes(fake.host);
    indexes.retain();
    fake.emitDocumentChange();
    indexes.requestRefresh();
    await settle();
    expect(fake.passes).toHaveLength(0);

    fake.setReady(true);
    fake.setReady(true);
    await settle();
    expect(fake.passes).toHaveLength(2);
    expect(fake.passes.every((pass) => pass.onProgress !== undefined)).toBe(
      true,
    );

    // Requests made while the database was closed were dropped, so the
    // catch-up pass advances the revision even when it indexed nothing.
    for (const pass of fake.passes.splice(0)) pass.resolve(result(2, 0));
    await settle();
    expect(indexes.getSnapshot().search.revision).toBe(1);
    expect(indexes.getSnapshot().calendar.revision).toBe(1);
  });

  test("folds document changes during a pass into one follow-up that advances the revision", async () => {
    const fake = createFakeHost();
    const { indexes } = createDocumentIndexes(fake.host);
    indexes.retain();
    await settle();

    fake.emitDocumentChange();
    fake.emitDocumentChange();
    fake.emitDocumentChange();
    for (const pass of fake.passes.splice(0)) pass.resolve(result(1, 1));
    await settle();

    expect(fake.passes.map((pass) => pass.name)).toEqual([
      "search",
      "calendar",
    ]);
    expect(fake.passes.every((pass) => pass.onProgress === undefined)).toBe(
      true,
    );
    expect(indexes.getSnapshot().search.revision).toBe(1);

    for (const pass of fake.passes.splice(0)) pass.resolve(result(1, 0));
    await settle();
    expect(fake.passes).toHaveLength(0);
    expect(indexes.getSnapshot().search.revision).toBe(2);
    expect(indexes.getSnapshot().calendar.revision).toBe(2);
  });

  test("nests retains, and the last release cancels passes and drops their results", async () => {
    const fake = createFakeHost();
    const { indexes } = createDocumentIndexes(fake.host);
    const releaseFirst = indexes.retain();
    const releaseSecond = indexes.retain();
    await settle();
    expect(fake.passes).toHaveLength(2);

    releaseFirst();
    releaseFirst();
    expect(fake.passes.some((pass) => pass.signal.aborted)).toBe(false);

    releaseSecond();
    expect(fake.passes.every((pass) => pass.signal.aborted)).toBe(true);
    expect(fake.documentListeners.size).toBe(0);
    expect(fake.runtimeListeners.size).toBe(0);
    for (const pass of fake.passes.splice(0)) pass.resolve(result(5, 5));
    await settle();
    expect(indexes.getSnapshot().search).toEqual({
      revision: 0,
      state: { status: "idle" },
    });

    fake.emitDocumentChange();
    indexes.requestRefresh();
    await settle();
    expect(fake.passes).toHaveLength(0);
  });

  test("stops both indexes before a listener can retain them again", async () => {
    const fake = createFakeHost();
    const { indexes } = createDocumentIndexes(fake.host);
    const release = indexes.retain();
    await settle();
    for (const pass of fake.passes.splice(0)) pass.resolve(result(1, 1));
    await settle();

    const seen: string[] = [];
    let retained = false;
    indexes.subscribe(() => {
      const { calendar, search } = indexes.getSnapshot();
      seen.push(`${search.state.status}/${calendar.state.status}`);
      if (!retained && search.state.status === "idle") {
        retained = true;
        indexes.retain();
      }
    });
    release();
    await settle();

    expect(seen[0]).toBe("idle/idle");
    expect(fake.passes.map((pass) => pass.name)).toEqual([
      "search",
      "calendar",
    ]);
    expect(fake.passes.every((pass) => !pass.signal.aborted)).toBe(true);
  });

  test("starts no pass when released before it begins", async () => {
    const fake = createFakeHost();
    const { indexes } = createDocumentIndexes(fake.host);
    indexes.retain()();
    await settle();
    expect(fake.passes).toHaveLength(0);
  });

  test("logs a failed pass as an error, but not a cancelled one or a closed database", async () => {
    const fake = createFakeHost();
    const { indexes } = createDocumentIndexes(fake.host);
    const release = indexes.retain();
    await settle();
    const [search, calendar] = fake.passes.splice(0);
    search?.reject(new Error("disk I/O error"));
    calendar?.reject(new Error("DB has been closed."));
    await settle();

    expect(indexes.getSnapshot().search.state).toEqual({
      message: "disk I/O error",
      status: "error",
    });
    expect(indexes.getSnapshot().calendar.state).toEqual({ status: "idle" });
    expect(fake.loggedErrors.map((entry) => entry.message)).toEqual([
      "Search: failed to backfill document index.",
    ]);

    indexes.requestRefresh();
    await settle();
    release();
    for (const pass of fake.passes.splice(0)) {
      pass.reject(new Error("The operation was aborted"));
    }
    await settle();
    expect(fake.loggedErrors).toHaveLength(1);
  });

  test("settles a failed pass and runs the queued one even if logging throws", async () => {
    const fake = createFakeHost();
    const { indexes } = createDocumentIndexes({
      ...fake.host,
      logError: () => {
        throw new Error("logger unavailable");
      },
    });
    indexes.retain();
    await settle();
    fake.emitDocumentChange();
    const [search] = fake.passes.splice(0);
    search?.reject(new Error("disk I/O error"));
    await settle();

    expect(indexes.getSnapshot().search.state).toEqual({
      message: "disk I/O error",
      status: "error",
    });
    expect(fake.passes.map((pass) => pass.name)).toContain("search");
  });

  test("refreshes both indexes on request while retained", async () => {
    const fake = createFakeHost();
    const { indexes } = createDocumentIndexes(fake.host);
    indexes.requestRefresh();
    await settle();
    expect(fake.passes).toHaveLength(0);

    indexes.retain();
    await settle();
    for (const pass of fake.passes.splice(0)) pass.resolve(result(3, 0));
    await settle();
    expect(indexes.getSnapshot().search.revision).toBe(1);

    indexes.requestRefresh();
    await settle();
    for (const pass of fake.passes.splice(0)) pass.resolve(result(3, 0));
    await settle();
    expect(indexes.getSnapshot().search.revision).toBe(2);
    expect(indexes.getSnapshot().calendar.revision).toBe(2);
  });

  test("dispose stops indexing and later retains do nothing", async () => {
    const fake = createFakeHost();
    const { dispose, indexes } = createDocumentIndexes(fake.host);
    indexes.retain();
    await settle();
    dispose();
    expect(fake.passes.every((pass) => pass.signal.aborted)).toBe(true);
    fake.passes.splice(0);

    const release = indexes.retain();
    release();
    fake.emitDocumentChange();
    await settle();
    expect(fake.passes).toHaveLength(0);
  });
});
