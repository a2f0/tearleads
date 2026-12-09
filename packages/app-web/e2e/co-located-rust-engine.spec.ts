import { expect, type Page, test } from "@playwright/test";

interface FixtureResult {
  readonly kind?: string;
  readonly bytes?: Uint8Array;
  readonly result?: unknown;
  readonly localIds?: ReadonlyArray<string>;
}

interface FixtureHandle {
  execute(command: Record<string, unknown>): Promise<FixtureResult>;
  getInvalidations(): string[][];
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
      displayName: "Chromium OPFS Folder",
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
      text: "Persisted across Chromium OPFS reload and failover",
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

test("co-located Rust engine Dedicated Worker persists OPFS SQLite + encrypted SAHPool blobs and fails over across tabs", async ({
  context,
}) => {
  const suffix = crypto.randomUUID().slice(0, 8);
  const db = `e2e-rust-${suffix}`;
  const scope = `scope-rust-${suffix}`;
  const key = "b".repeat(64);
  const query = `?db=${db}&scope=${scope}&key=${key}&peer=peer-${suffix}`;
  const secretText = "CHROMIUM_OPFS_SAHPOOL_PLAINTEXT_MUST_NEVER_APPEAR_RAW";

  const pageA = await context.newPage();
  const pageB = await context.newPage();

  await pageA.goto(`/e2e/rust-engine-worker${query}&tab=tab-A`);
  await expect(pageA.locator("output")).toHaveText("Rust engine leader");

  await pageB.goto(`/e2e/rust-engine-worker${query}&tab=tab-B`);
  await expect(pageB.locator("output")).toHaveText("Rust engine follower");

  await seedViaFollowerTab(pageB, secretText);

  await expect
    .poll(async () =>
      pageB.evaluate(() => {
        const api = Reflect.get(
          globalThis,
          "__tearleadsRustEngineFixture",
        ) as FixtureHandle;
        return api.getInvalidations().flat();
      }),
    )
    .toEqual(expect.arrayContaining(["containers", "documents"]));

  await pageA.evaluate(() =>
    (
      Reflect.get(globalThis, "__tearleadsRustEngineFixture") as FixtureHandle
    ).close(),
  );
  await pageA.close();
  await expect(pageB.locator("output")).toHaveText("Rust engine leader");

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
  await expect(pageB.locator("output")).toHaveText("Rust engine leader");
  await verifyReloadAndEncryptedBackup(pageB, secretText);

  await pageB.evaluate(() =>
    (
      Reflect.get(globalThis, "__tearleadsRustEngineFixture") as FixtureHandle
    ).deleteDatabase(),
  );
});
