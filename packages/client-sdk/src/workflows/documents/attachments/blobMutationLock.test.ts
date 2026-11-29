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

test("multi-tab orphan reclaim serializes with sibling connection hydration and preserves live bytes", async () => {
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

    let tab2Entered = false;
    const tab2Hydrate = runSerializedDocumentBlobMutation(
      tab2Db.execSql,
      storageKey,
      async () => {
        tab2Entered = true;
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
    await Promise.resolve();
    expect(tab2Entered).toBe(false);

    releaseDelete();
    await tab1Reclaim;
    expect(await tab2Hydrate).toBe(true);
    expect(await sharedBlobStore.readBytes(storageKey)).toEqual(liveBytes);
  } finally {
    await shared.close();
  }
}, 20_000);

test("blob mutations acquire navigator.locks when Web Locks is available", async () => {
  const execSql = (async () => []) as ExecSql;
  const acquiredNames: string[] = [];
  const originalNavigator = Object.getOwnPropertyDescriptor(
    globalThis,
    "navigator",
  );
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: {
      locks: {
        request: async (name: string, fn: () => Promise<void>) => {
          acquiredNames.push(name);
          await fn();
        },
      },
    },
  });
  try {
    const value = await runSerializedDocumentBlobMutation(
      execSql,
      "weblock-key",
      () => "ok",
    );
    expect(value).toBe("ok");
    expect(acquiredNames).toEqual(["tearleads-blob-mutation:weblock-key"]);
  } finally {
    if (originalNavigator) {
      Object.defineProperty(globalThis, "navigator", originalNavigator);
    } else {
      Reflect.deleteProperty(globalThis, "navigator");
    }
  }
});
