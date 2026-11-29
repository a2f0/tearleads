import { expect, test } from "bun:test";
import { createSharedWorkerSqliteConnections } from "../../../../test/helpers/data/sharedWorkerSqliteConnections";
import {
  type BlobBytes,
  type BlobStore,
  createBlobByteSource,
} from "../../../data/blobs/blobContracts";
import { defaultDocumentProjectorRegistry } from "../../../data/documents/documentKinds";
import { sqlDocumentsPersistence } from "../../../data/persistence/documents/documentsPersistence";
import { createDomainScope } from "../../../data/shared/domainScope";
import {
  type ExecSql,
  runSerializedSqlMutation,
} from "../../../data/sqlite/sqlSchema";
import type { DocumentsWorkflowRuntimeGroups } from "../runtime";
import { saveHydratedDocumentAttachment } from "./attachmentPersistence";
import { runSerializedDocumentBlobMutation } from "./blobMutationLock";
import { reclaimDocumentOrphanBlobs } from "./orphanBlobReclaims";

async function withMockNavigatorLocks<T>(
  run: (acquiredNames: string[]) => Promise<T>,
): Promise<T> {
  const acquiredNames: string[] = [];
  const queues = new Map<string, Promise<void>>();
  const originalNavigator = Object.getOwnPropertyDescriptor(
    globalThis,
    "navigator",
  );
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: {
      locks: {
        request: async <R>(
          name: string,
          optionsOrFn: unknown,
          maybeFn?: () => Promise<R> | R,
        ) => {
          const fn =
            typeof optionsOrFn === "function"
              ? (optionsOrFn as () => Promise<R> | R)
              : maybeFn;
          if (!fn) throw new Error("Expected lock callback");
          acquiredNames.push(name);
          const previous = queues.get(name) ?? Promise.resolve();
          let release = () => {};
          const current = new Promise<void>((resolve) => {
            release = resolve;
          });
          const queued = previous.catch(() => undefined).then(() => current);
          queues.set(name, queued);
          await previous.catch(() => undefined);
          try {
            return await fn();
          } finally {
            release();
            if (queues.get(name) === queued) queues.delete(name);
          }
        },
      },
    },
  });
  try {
    return await run(acquiredNames);
  } finally {
    if (originalNavigator) {
      Object.defineProperty(globalThis, "navigator", originalNavigator);
    } else {
      Reflect.deleteProperty(globalThis, "navigator");
    }
  }
}

test("blob mutations serialize per key without blocking other keys", async () => {
  const execSql = (async () => []) as ExecSql;
  let releaseFirst: () => void = () => undefined;
  const firstBlocked = new Promise<void>((resolve) => {
    releaseFirst = resolve;
  });
  let markFirstStarted: () => void = () => undefined;
  const firstStarted = new Promise<void>((resolve) => {
    markFirstStarted = resolve;
  });
  let sameKeyStarted = false;
  let otherKeyStarted = false;

  const first = runSerializedDocumentBlobMutation(
    execSql,
    "shared-key",
    async () => {
      markFirstStarted();
      await firstBlocked;
    },
  );
  await firstStarted;
  const sameKey = runSerializedDocumentBlobMutation(
    execSql,
    "shared-key",
    () => {
      sameKeyStarted = true;
    },
  );
  const otherKey = runSerializedDocumentBlobMutation(
    execSql,
    "other-key",
    () => {
      otherKeyStarted = true;
    },
  );
  await otherKey;

  const sameKeyWasBlocked = !sameKeyStarted;
  releaseFirst();
  await Promise.all([first, sameKey]);
  expect(otherKeyStarted).toBe(true);
  expect(sameKeyWasBlocked).toBe(true);
  expect(sameKeyStarted).toBe(true);
});

// Without Web Locks (non-browser runtimes and isolated per-test databases),
// each SQLite connection owns its own blob store so distinct connections must
// not contend; multi-tab browsers sharing OPFS serialize via `navigator.locks`.
test("independent database connections do not contend on the same storage key without Web Locks", async () => {
  const originalNavigator = Object.getOwnPropertyDescriptor(
    globalThis,
    "navigator",
  );
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: {},
  });
  try {
    const dbA = (async () => []) as ExecSql;
    const dbB = (async () => []) as ExecSql;
    let releaseA = () => {};
    const holdA = new Promise<void>((resolve) => {
      releaseA = resolve;
    });
    let markAStarted = () => {};
    const aStarted = new Promise<void>((resolve) => {
      markAStarted = resolve;
    });
    let bCompleted = false;

    const runA = runSerializedDocumentBlobMutation(
      dbA,
      "shared-key",
      async () => {
        markAStarted();
        await holdA;
      },
    );
    await aStarted;
    await runSerializedDocumentBlobMutation(dbB, "shared-key", () => {
      bCompleted = true;
    });
    expect(bCompleted).toBe(true);
    releaseA();
    await runA;
  } finally {
    if (originalNavigator) {
      Object.defineProperty(globalThis, "navigator", originalNavigator);
    } else {
      Reflect.deleteProperty(globalThis, "navigator");
    }
  }
});

test("blob mutations share a queue with wrapped SQL executors", async () => {
  const execSql = (async () => []) as ExecSql;
  let lockedExecSql: ExecSql | undefined;
  await runSerializedSqlMutation(execSql, (locked) => {
    lockedExecSql = locked;
  });
  if (!lockedExecSql) throw new Error("Expected a locked SQL executor");

  let releaseFirst: () => void = () => undefined;
  const firstBlocked = new Promise<void>((resolve) => {
    releaseFirst = resolve;
  });
  let markFirstStarted: () => void = () => undefined;
  const firstStarted = new Promise<void>((resolve) => {
    markFirstStarted = resolve;
  });
  let canonicalStarted = false;

  const wrapped = runSerializedDocumentBlobMutation(
    lockedExecSql,
    "shared-key",
    async () => {
      markFirstStarted();
      await firstBlocked;
    },
  );
  await firstStarted;
  const canonical = runSerializedDocumentBlobMutation(
    execSql,
    "shared-key",
    () => {
      canonicalStarted = true;
    },
  );
  await Promise.resolve();
  expect(canonicalStarted).toBe(false);

  releaseFirst();
  await Promise.all([wrapped, canonical]);
  expect(canonicalStarted).toBe(true);
});

test("multi-tab orphan reclaim serializes via Web Locks with sibling hydration and preserves live bytes", async () => {
  const storageKey = `blob-multitab-${crypto.randomUUID()}`;
  const liveBytes = new TextEncoder().encode(
    "live hydrated bytes",
  ) as BlobBytes;
  const oldBytes = new TextEncoder().encode("old bytes") as BlobBytes;
  const now = "2026-11-28T12:00:00.000Z";
  const shared = createSharedWorkerSqliteConnections({
    key: "0123456789abcdef0123456789abcdef",
  });
  let markEnteringDelete = () => {};
  const enteringDelete = new Promise<void>((resolve) => {
    markEnteringDelete = resolve;
  });
  let releaseDelete = () => {};
  const holdDelete = new Promise<void>((resolve) => {
    releaseDelete = resolve;
  });

  await withMockNavigatorLocks(async (acquiredNames) => {
    try {
      const tab1Db = await shared.connect("tab1");
      const tab2Db = await shared.connect("tab2");
      await sqlDocumentsPersistence.ensureSchema(tab1Db.execSql);
      await tab1Db.execSql(
        `INSERT INTO documents (app_kind, local_id, document_id, snapshot_end_version, updated_at)
         VALUES ('documents', 'doc-b-local', 'doc-b-remote', 'v1', ?)`,
        [now],
      );
      await tab1Db.execSql(
        `INSERT INTO document_orphan_blob_reclaims (storage_key) VALUES (?)`,
        [storageKey],
      );

      const files = new Map<string, BlobBytes>([[storageKey, oldBytes]]);
      const sharedBlobStore: BlobStore = {
        deleteBytes: async (key) => {
          files.delete(key);
        },
        openByteSource: async (key) => {
          const bytes = files.get(key);
          return bytes ? createBlobByteSource(bytes) : null;
        },
        readBytes: async (key) => files.get(key) ?? null,
        writeByteSource: async () => undefined,
        writeBytes: async (key, bytes) => {
          files.set(key, bytes);
        },
      };
      const tab1Runtime: DocumentsWorkflowRuntimeGroups = {
        auth: {
          defaultOrganizationId: null,
          isAuthenticated: true,
          organizationId: null,
          userId: null,
        },
        crypto: {
          encapsulationKeyPair: null,
          signingFingerprint: null,
          signingKeyPair: null,
        },
        infra: {
          blobStore: {
            ...sharedBlobStore,
            deleteBytes: async (key) => {
              markEnteringDelete();
              await holdDelete;
              await sharedBlobStore.deleteBytes(key);
            },
          },
          dbStatus: "ready",
          documentProjectors: defaultDocumentProjectorRegistry,
          execSql: tab1Db.execSql,
        },
        state: {
          containerId: null,
          domainScope: createDomainScope(),
          events: [],
          online: true,
        },
        util: {
          log: () => undefined,
          reportSecurityIncident: async () => undefined,
        },
      };

      const tab1Reclaim = reclaimDocumentOrphanBlobs(tab1Runtime);
      await enteringDelete;

      const tab2Hydrate = runSerializedDocumentBlobMutation(
        tab2Db.execSql,
        storageKey,
        async () => {
          await sharedBlobStore.writeBytes(storageKey, liveBytes);
          return saveHydratedDocumentAttachment({
            attachment: {
              blobId: "shared-blob-id-1",
              byteLength: liveBytes.byteLength,
              contentSha256: "a".repeat(64),
              detachedAt: null,
              localId: "doc-b-local",
              mimeType: "text/plain",
              slotId: "slot-b",
              storageKey,
            },
            execSql: tab2Db.execSql,
            expectedSnapshotEndVersion: "v1",
            expectedStorageKey: null,
            persistence: sqlDocumentsPersistence,
            stillCurrent: () => true,
          });
        },
      );

      releaseDelete();
      await tab1Reclaim;
      expect(await tab2Hydrate).toBe(true);
      expect(await sharedBlobStore.readBytes(storageKey)).toEqual(liveBytes);
      expect(
        acquiredNames.filter((name) =>
          name.startsWith("tearleads-blob-mutation:"),
        ),
      ).toEqual([
        `tearleads-blob-mutation:${storageKey}`,
        `tearleads-blob-mutation:${storageKey}`,
      ]);
    } finally {
      await shared.close();
    }
  });
}, 20_000);

test("blob mutations return the operation result through navigator.locks", async () => {
  const execSql = (async () => []) as ExecSql;
  await withMockNavigatorLocks(async (acquiredNames) => {
    const value = await runSerializedDocumentBlobMutation(
      execSql,
      "weblock-key",
      () => "ok",
    );
    expect(value).toBe("ok");
    expect(acquiredNames).toEqual(["tearleads-blob-mutation:weblock-key"]);
  });
});
