import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type BrowserContext,
  expect,
  type Page,
  test,
  webkit,
} from "@playwright/test";

interface FixtureResult {
  readonly kind?: string;
  readonly bytes?: Uint8Array;
  readonly result?: unknown;
  readonly snapshot?: Record<string, unknown>;
  readonly localIds?: ReadonlyArray<string>;
}

interface FixtureHandle {
  execute(command: Record<string, unknown>): Promise<FixtureResult>;
  blobWriteText(storageKey: string, text: string): Promise<void>;
  blobReadRange(
    storageKey: string,
    offset: number,
    byteLength: number,
  ): Promise<string | null>;
  blobDelete(storageKey: string): Promise<void>;
  getInvalidations(): string[][];
  getLeaderChanges(): ReadonlyArray<{
    readonly role: "leader" | "follower";
    readonly epoch: number;
    readonly leaderId: string;
    readonly isFailover: boolean;
  }>;
  close(): Promise<void>;
  deleteDatabase(): Promise<void>;
  inspectRawOpfsBlobPack(scopeKey: string): Promise<{
    readonly totalBytes: number;
    readonly decodedLatin1: string;
  }>;
}

async function execOnPage(
  page: Page,
  command: Record<string, unknown>,
): Promise<FixtureResult> {
  return page.evaluate((cmd) => {
    const api = Reflect.get(
      globalThis,
      "__tearleadsRustEngineFixture",
    ) as FixtureHandle;
    return api.execute(cmd);
  }, command);
}

async function seedViaFollowerTab(
  pageB: Page,
  secretText: string,
): Promise<void> {
  const upsert = await execOnPage(pageB, {
    method: "upsertContainer",
    params: {
      displayName: "OPFS Folder",
      id: "ctr-opfs-1",
      organizationId: "org-e2e",
    },
  });
  expect(upsert.kind).toBe("containerUpserted");

  const secretRaw = new TextEncoder().encode(secretText);
  const digestBytes = new Uint8Array(
    await crypto.subtle.digest("SHA-256", secretRaw),
  );
  const contentSha256 = Array.from(digestBytes, (b) =>
    b.toString(16).padStart(2, "0"),
  ).join("");
  const secretBytes = Array.from(secretRaw);
  const written = await pageB.evaluate(
    async ({ bytes, storageKey }) => {
      const api = Reflect.get(
        globalThis,
        "__tearleadsRustEngineFixture",
      ) as FixtureHandle;
      return api.execute({
        bytes: new Uint8Array(bytes),
        method: "writeBlob",
        storageKey,
      });
    },
    { bytes: secretBytes, storageKey: "blob-opfs-1" },
  );
  expect(written.kind).toBe("blobWritten");

  const saved = await execOnPage(pageB, {
    method: "saveDocument",
    params: {
      attachments: [
        {
          byteLength: secretRaw.byteLength,
          contentSha256,
          mimeType: "text/plain",
          name: "secret.txt",
          slotId: "slot-opfs-1",
          storageKey: "blob-opfs-1",
        },
      ],
      containerId: "ctr-opfs-1",
      documentKind: "note",
      fields: { title: "OPFS Persisted Note" },
      localId: "doc-opfs-1",
      organizationId: "org-e2e",
      text: "Persisted across OPFS reload and failover",
    },
  });
  expect(saved.kind).toBe("documentSaved");
}

async function verifyReloadAndEncryptedBackup(
  pageB: Page,
  secretText: string,
): Promise<void> {
  const search = await execOnPage(pageB, {
    method: "searchDocuments",
    query: "failover",
  });
  expect(search).toEqual({ kind: "searchResults", localIds: ["doc-opfs-1"] });

  const readBlob = await pageB.evaluate(async () => {
    const api = Reflect.get(
      globalThis,
      "__tearleadsRustEngineFixture",
    ) as FixtureHandle;
    const res = await api.execute({
      method: "readBlob",
      storageKey: "blob-opfs-1",
    });
    return new TextDecoder().decode(res.bytes ?? new Uint8Array());
  });
  expect(readBlob).toBe(secretText);

  const backupMeta = await pageB.evaluate(async () => {
    const api = Reflect.get(
      globalThis,
      "__tearleadsRustEngineFixture",
    ) as FixtureHandle;
    const exported = await api.execute({
      method: "exportBackup",
      options: {
        includeBlobs: true,
        kdfIterations: 1_000,
        password: "e2e-backup-password",
      },
    });
    const result = exported.result as {
      readonly bytes: Uint8Array;
      readonly blobCount: number;
    };
    const inspected = await api.execute({
      archiveBytes: result.bytes,
      method: "inspectBackup",
      password: "e2e-backup-password",
    });
    return { blobCount: result.blobCount, inspected: inspected.result };
  });
  expect(backupMeta.blobCount).toBe(1);
  expect(backupMeta.inspected).toMatchObject({
    encrypted: true,
    format: "tearleads.local-backup.manifest",
    version: 19,
  });
}

async function verifyInteractiveSessionHistoryAndBackfill(
  pageB: Page,
): Promise<void> {
  const opened = await execOnPage(pageB, {
    method: "openDocumentSession",
    params: {
      containerId: "ctr-opfs-1",
      createIfMissing: true,
      documentKind: "note",
      initialSeedTag: "e2e-session-seed-v1",
      initialText: "Initial browser session text",
      localId: "doc-session-e2e-1",
      organizationId: "org-e2e",
      userId: "user-e2e",
    },
  });
  expect(opened.kind).toBe("documentSessionSnapshot");
  expect(opened.snapshot).toMatchObject({
    created: true,
    localId: "doc-session-e2e-1",
    text: "Initial browser session text",
  });

  const staged = await execOnPage(pageB, {
    method: "applyDocumentSessionEdit",
    params: {
      commitMode: "stageOnly",
      edit: { kind: "setText", text: "Staged browser edit" },
      localId: "doc-session-e2e-1",
    },
  });
  expect(staged.kind).toBe("documentSessionSnapshot");
  expect(staged.snapshot).toMatchObject({
    persisted: false,
    text: "Staged browser edit",
    unsavedLocalEdits: true,
  });

  const flushed = await execOnPage(pageB, {
    method: "applyDocumentSessionEdit",
    params: { action: "flush", localId: "doc-session-e2e-1" },
  });
  expect(flushed.kind).toBe("documentSessionSnapshot");
  expect(flushed.snapshot).toMatchObject({
    persisted: true,
    text: "Staged browser edit",
    unsavedLocalEdits: false,
  });

  const history = await execOnPage(pageB, {
    method: "inspectDocumentHistory",
    params: {
      includeDiff: true,
      includeFoundingUpdate: true,
      localId: "doc-session-e2e-1",
      stopIndex: 0,
    },
  });
  expect(history.kind).toBe("documentHistoryInspected");
  expect(history.result).toMatchObject({
    foundingUpdate: { seedTag: "e2e-session-seed-v1" },
    localId: "doc-session-e2e-1",
  });

  const backfill = await execOnPage(pageB, {
    batchLimit: 10,
    method: "runIndexBackfillBatch",
    readOnly: true,
  });
  expect(backfill.kind).toBe("indexBackfillBatch");
  expect(backfill.result).toMatchObject({ done: true });

  const closed = await execOnPage(pageB, {
    localId: "doc-session-e2e-1",
    method: "closeDocumentSession",
  });
  expect(closed).toEqual({
    kind: "documentSessionClosed",
    result: {
      closed: true,
      discardedUnsavedEdits: false,
      localId: "doc-session-e2e-1",
    },
  });
}

async function verifyFailoverAndBlobStore(pageB: Page): Promise<void> {
  await expect(pageB.locator("output")).toHaveText("Rust engine leader", {
    timeout: 15_000,
  });
  await expect
    .poll(
      async () =>
        pageB.evaluate(() => {
          const api = Reflect.get(
            globalThis,
            "__tearleadsRustEngineFixture",
          ) as FixtureHandle;
          return api.getLeaderChanges();
        }),
      { timeout: 15_000 },
    )
    .toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          isFailover: true,
          leaderId: "tab-B",
          role: "leader",
        }),
      ]),
    );

  // Verify the SDK BlobStore adapter (writeBytes / openByteSource range read / deleteBytes) over OPFS SyncAccessHandle.
  const blobStoreRange = await pageB.evaluate(async () => {
    const api = Reflect.get(
      globalThis,
      "__tearleadsRustEngineFixture",
    ) as FixtureHandle;
    await api.blobWriteText("sdk-blob-1", "HELLO_CO_LOCATED_BLOB_STORE");
    const slice = await api.blobReadRange("sdk-blob-1", 6, 10);
    await api.blobDelete("sdk-blob-1");
    const afterDelete = await api.blobReadRange("sdk-blob-1", 0, 5);
    return { afterDelete, slice };
  });
  expect(blobStoreRange).toEqual({ afterDelete: null, slice: "CO_LOCATED" });
}

async function openOpfsContext(
  browserName: string,
  defaultContext: BrowserContext,
  baseURL: string | undefined,
): Promise<{
  readonly context: BrowserContext;
  readonly cleanup: () => Promise<void>;
}> {
  if (browserName !== "webkit") {
    return { cleanup: async () => {}, context: defaultContext };
  }
  // Playwright's default WebKit context uses a non-persistent data store
  // (Private Browsing), where WebKit rejects navigator.storage.getDirectory().
  // Launch a temporary persistent profile (Playwright's runner still hooks it
  // for trace: "retain-on-failure") so WebKit enables OPFS SyncAccessHandle.
  const userDataDir = await mkdtemp(join(tmpdir(), "tearleads-webkit-opfs-"));
  try {
    const persistent = await webkit.launchPersistentContext(userDataDir, {
      ...(baseURL !== undefined ? { baseURL } : {}),
    });
    return {
      cleanup: async () => {
        try {
          await persistent.close();
        } finally {
          await rm(userDataDir, { force: true, recursive: true });
        }
      },
      context: persistent,
    };
  } catch (error) {
    await rm(userDataDir, { force: true, recursive: true });
    throw error;
  }
}

test("co-located Rust engine Dedicated Worker persists OPFS SQLite + encrypted SAHPool blobs and fails over across tabs", {
  tag: "@cross-browser",
}, async ({ baseURL, browserName, context: defaultContext }) => {
  test.setTimeout(60_000);
  const { cleanup, context } = await openOpfsContext(
    browserName,
    defaultContext,
    baseURL,
  );
  try {
    const suffix = crypto.randomUUID().slice(0, 8);
    const db = `e2e-rust-${suffix}`;
    const scope = `scope-rust-${suffix}`;
    const key = "b".repeat(64);
    const query = `?db=${db}&scope=${scope}&key=${key}&peer=peer-${suffix}`;
    const secretText = "BROWSER_OPFS_SAHPOOL_PLAINTEXT_MUST_NEVER_APPEAR_RAW";

    const pageA = await context.newPage();
    const pageB = await context.newPage();

    await pageA.goto(`/e2e/rust-engine-worker${query}&tab=tab-A`);
    await expect(pageA.locator("output")).toHaveText("Rust engine leader", {
      timeout: 15_000,
    });

    await pageB.goto(`/e2e/rust-engine-worker${query}&tab=tab-B`);
    await expect(pageB.locator("output")).toHaveText("Rust engine follower", {
      timeout: 15_000,
    });

    await seedViaFollowerTab(pageB, secretText);

    await expect
      .poll(
        async () =>
          pageB.evaluate(() => {
            const api = Reflect.get(
              globalThis,
              "__tearleadsRustEngineFixture",
            ) as FixtureHandle;
            return api.getInvalidations().flat();
          }),
        { timeout: 15_000 },
      )
      .toEqual(expect.arrayContaining(["containers", "documents"]));

    await pageA.evaluate(() =>
      (
        Reflect.get(globalThis, "__tearleadsRustEngineFixture") as FixtureHandle
      ).close(),
    );
    await pageA.close();
    await verifyFailoverAndBlobStore(pageB);

    // Close Tab B cleanly so OPFS SyncAccessHandles release, then inspect raw OPFS bytes.
    await pageB.evaluate(() =>
      (
        Reflect.get(globalThis, "__tearleadsRustEngineFixture") as FixtureHandle
      ).close(),
    );
    const rawPack = await pageB.evaluate((targetScope) => {
      const api = Reflect.get(
        globalThis,
        "__tearleadsRustEngineFixture",
      ) as FixtureHandle;
      return api.inspectRawOpfsBlobPack(targetScope);
    }, scope);
    expect(rawPack.totalBytes).toBeGreaterThan(secretText.length);
    expect(rawPack.decodedLatin1).toContain(
      "tearleads.local-blob-store.encrypted.v2",
    );
    expect(rawPack.decodedLatin1).not.toContain(secretText);

    await pageB.reload();
    await expect(pageB.locator("output")).toHaveText("Rust engine leader", {
      timeout: 15_000,
    });
    await verifyReloadAndEncryptedBackup(pageB, secretText);
    await verifyInteractiveSessionHistoryAndBackfill(pageB);

    await pageB.evaluate(() =>
      (
        Reflect.get(globalThis, "__tearleadsRustEngineFixture") as FixtureHandle
      ).deleteDatabase(),
    );
  } finally {
    await cleanup();
  }
});
