import { expect, test } from "bun:test";
import {
  ApiRequestMetrics,
  createMemoryBlobStore,
  Tearleads,
} from "@tearleads/client-sdk";
import type { SQLiteRuntime } from "@tearleads/client-sdk/sqlite";
import { createIdentitySeedPhrase } from "@tearleads/crypto";
import { createTestExecSql } from "@tearleads/test-utils";
import { createDocumentOperation } from "@tearleads/validators/operation";
import { APP_DOCUMENT_PROJECTOR_DEFINITIONS } from "../../document-types/projectors";
import {
  type BrowserDatabaseReopener,
  runBrowserSyncRefusalsSeed,
} from "./browserSeedExecution";
import { createLiveSeedSession } from "./liveSeedSession";
import { isSeedAbortError } from "./seedSession";

async function createInMemorySdk(
  name: string,
  onExec?: (sql: string) => Promise<void> | void,
) {
  const db = await createTestExecSql(name);
  const client: SQLiteRuntime["client"] = {
    close: async () => ({ ok: true }),
    delete: async () => ({ ok: true }),
    destroy() {},
    exec: async ({ bind, rowMode, sql }) => {
      await onExec?.(sql);
      return {
        ok: true,
        rows: await db.execSql(sql, bind, { rowMode: rowMode ?? "object" }),
      };
    },
    init: async () => ({ ok: true }),
    ping: async () => ({ ok: true, message: "pong" }),
    wipeStorage: async () => ({ ok: true }),
  };
  const metrics = new ApiRequestMetrics();
  const sdk = new Tearleads({
    apiRequestMetrics: metrics,
    blobStoreFactory: () => createMemoryBlobStore(),
    database: { client, id: name },
    documentProjectors: APP_DOCUMENT_PROJECTOR_DEFINITIONS,
    identityProvisioning: "manual",
  });
  await sdk.identity.importSeedPhrase(createIdentitySeedPhrase());
  await sdk.session.bootstrapLocalRootContainer();
  return { db, metrics, sdk };
}

test("createLiveSeedSession diffs failures against a run-start baseline", async () => {
  const { db, metrics, sdk } = await createInMemorySdk("live-seed-session");
  try {
    const fingerprint = sdk.identity.signingFingerprint;
    if (!fingerprint) throw new Error("Missing signing fingerprint.");
    sdk.session.setUserId("user-1");

    // Prior cumulative failure before the run begins must not fail a later run.
    metrics.begin(fingerprint, createDocumentOperation)("failed");

    const controller = new AbortController();
    const session = createLiveSeedSession({
      sdk,
      signal: controller.signal,
    });
    expect(() => session.assertNoFailures()).not.toThrow();

    // Expected seed failure during the run is tolerated once recorded.
    metrics.begin(fingerprint, createDocumentOperation)("failed");
    session.recordExpectedSeedFailure("verified purge");
    expect(() => session.assertNoFailures()).not.toThrow();

    // An additional unexpected failure during the run throws.
    metrics.begin(fingerprint, createDocumentOperation)("failed");
    expect(() => session.assertNoFailures()).toThrow(
      "POST /documents failed 1 time(s)",
    );
  } finally {
    sdk.dispose();
    db.close();
  }
});

test("runBrowserSyncRefusalsSeed writes 16 local fixtures idempotently and restores sync", async () => {
  const { db, sdk } = await createInMemorySdk("browser-sync-refusals-local");
  try {
    const fingerprint = sdk.identity.signingFingerprint;
    if (!fingerprint) throw new Error("Missing signing fingerprint.");
    sdk.session.setOrganizationId("org-personal");
    sdk.session.setSyncEnabled(true);

    let clearedCount = 0;
    const reopenedFingerprints: string[] = [];
    const persistentDatabase: BrowserDatabaseReopener = {
      clearWorker: () => {
        clearedCount += 1;
      },
      ensureIdentityReady: async (nextFingerprint) => {
        reopenedFingerprints.push(nextFingerprint);
      },
      persistenceMode: "opfs-sahpool",
    };

    const controller = new AbortController();
    const first = await runBrowserSyncRefusalsSeed({
      database: persistentDatabase,
      includeRemote: false,
      sdk,
      signal: controller.signal,
    });

    expect(first.summary).toContain("16 local fixtures");
    expect(sdk.session.syncEnabled).toBe(true);
    expect(clearedCount).toBe(1);
    expect(reopenedFingerprints).toEqual([fingerprint]);

    const noticeRows = await db.execSql(
      `SELECT kind, refusal_code FROM local_sync_notices`,
    );
    expect(noticeRows).toEqual([
      { kind: "container_move_reverted", refusal_code: "path_too_deep" },
    ]);

    const refusalDocs = await db.execSql(
      `SELECT sync_failure_code FROM documents WHERE sync_failure_code IS NOT NULL`,
    );
    expect(refusalDocs.length).toBe(6);

    // Re-running on memory persistence stays idempotent and skips clearWorker.
    const memoryDatabase: BrowserDatabaseReopener = {
      clearWorker: () => {
        clearedCount += 1;
      },
      ensureIdentityReady: async () => {},
      persistenceMode: "memory",
    };
    const second = await runBrowserSyncRefusalsSeed({
      database: memoryDatabase,
      includeRemote: false,
      sdk,
      signal: controller.signal,
    });
    expect(second.summary).toContain("16 local fixtures");
    expect(clearedCount).toBe(1);
    expect(sdk.session.syncEnabled).toBe(true);
  } finally {
    sdk.dispose();
    db.close();
  }
});

test("runBrowserSyncRefusalsSeed aborts mid-run without reopening worker or finishing writes", async () => {
  const controller = new AbortController();
  let triggeredAbort = false;
  const { db, sdk } = await createInMemorySdk(
    "browser-sync-refusals-abort",
    (sql) => {
      if (!triggeredAbort && sql.includes("foreign_container_create")) {
        triggeredAbort = true;
        controller.abort();
      }
    },
  );
  try {
    sdk.session.setOrganizationId("org-personal");
    sdk.session.setSyncEnabled(true);

    let clearedCount = 0;
    const reopenedFingerprints: string[] = [];
    const database: BrowserDatabaseReopener = {
      clearWorker: () => {
        clearedCount += 1;
      },
      ensureIdentityReady: async (nextFingerprint) => {
        reopenedFingerprints.push(nextFingerprint);
      },
      persistenceMode: "opfs-sahpool",
    };

    let caughtError: unknown = null;
    try {
      await runBrowserSyncRefusalsSeed({
        database,
        includeRemote: false,
        sdk,
        signal: controller.signal,
      });
    } catch (error) {
      caughtError = error;
    }

    expect(triggeredAbort).toBe(true);
    expect(isSeedAbortError(caughtError)).toBe(true);
    expect(clearedCount).toBe(0);
    expect(reopenedFingerprints).toEqual([]);
    expect(sdk.session.syncEnabled).toBe(true);

    const noticeRows = await db.execSql(`SELECT id FROM local_sync_notices`);
    expect(noticeRows).toEqual([]);
  } finally {
    sdk.dispose();
    db.close();
  }
});

test("runBrowserSyncRefusalsSeed stops on identity change without clobbering the new session", async () => {
  let switchedIdentity = false;
  let sdkRef: Tearleads | null = null;
  const { db, sdk } = await createInMemorySdk(
    "browser-sync-refusals-identity-switch",
    async (sql) => {
      if (
        !switchedIdentity &&
        sdkRef &&
        sql.includes("foreign_container_create")
      ) {
        switchedIdentity = true;
        await sdkRef.identity.importSeedPhrase(createIdentitySeedPhrase());
        sdkRef.session.setOrganizationId("org-next-identity");
        sdkRef.session.setSyncEnabled(false);
      }
    },
  );
  sdkRef = sdk;
  try {
    sdk.session.setOrganizationId("org-personal");
    sdk.session.setSyncEnabled(true);

    let clearedCount = 0;
    const reopenedFingerprints: string[] = [];
    const database: BrowserDatabaseReopener = {
      clearWorker: () => {
        clearedCount += 1;
      },
      ensureIdentityReady: async (nextFingerprint) => {
        reopenedFingerprints.push(nextFingerprint);
      },
      persistenceMode: "opfs-sahpool",
    };

    await expect(
      runBrowserSyncRefusalsSeed({
        database,
        includeRemote: false,
        sdk,
        signal: new AbortController().signal,
      }),
    ).rejects.toThrow("The active signing identity changed during seeding.");

    expect(switchedIdentity).toBe(true);
    expect(clearedCount).toBe(0);
    expect(reopenedFingerprints).toEqual([]);
    expect(sdk.session.organizationId).toBe("org-next-identity");
    expect(sdk.session.syncEnabled).toBe(false);

    const noticeRows = await db.execSql(`SELECT id FROM local_sync_notices`);
    expect(noticeRows).toEqual([]);
  } finally {
    sdk.dispose();
    db.close();
  }
});

test("runBrowserSyncRefusalsSeed respects live sync-mode changes made while seeding", async () => {
  let configuredSyncEnabled = true;
  const { db, sdk } = await createInMemorySdk(
    "browser-sync-refusals-sync-mode",
    (sql) => {
      if (sql.includes("foreign_container_create")) {
        configuredSyncEnabled = false;
      }
    },
  );
  try {
    sdk.session.setOrganizationId("org-personal");
    sdk.session.setSyncEnabled(true);

    const database: BrowserDatabaseReopener = {
      clearWorker: () => {},
      ensureIdentityReady: async () => {},
      persistenceMode: "memory",
    };

    await runBrowserSyncRefusalsSeed({
      database,
      getConfiguredSyncEnabled: () => configuredSyncEnabled,
      includeRemote: false,
      sdk,
      signal: new AbortController().signal,
    });

    expect(configuredSyncEnabled).toBe(false);
    expect(sdk.session.syncEnabled).toBe(false);
  } finally {
    sdk.dispose();
    db.close();
  }
});
