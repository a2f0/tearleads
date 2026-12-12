import { expect, test } from "bun:test";
import { openReadyContainerTree } from "@tearleads/app-domain/document-types/continuity/contactsContainer";
import { captureContinuityScope } from "@tearleads/app-domain/document-types/continuity/continuityScope";
import { APP_DOCUMENT_PROJECTOR_DEFINITIONS } from "@tearleads/app-domain/document-types/projectors";
import {
  isSeedAbortError,
  waitForIdleWithAbort,
} from "@tearleads/app-domain/providers/seed/seedSession";
import {
  ApiRequestMetrics,
  createMemoryBlobStore,
  Tearleads,
} from "@tearleads/client-sdk";
import type { SQLiteRuntime } from "@tearleads/client-sdk/sqlite";
import { createIdentitySeedPhrase } from "@tearleads/crypto";
import { createTestExecSql } from "@tearleads/test-utils";
import {
  createDocumentOperation,
  documentSyncOperation,
} from "@tearleads/validators/operation";
import { runBrowserSyncRefusalsSeed } from "./browserSyncRefusalsSeed";
import { createLiveSeedSession } from "./liveSeedSession";
import {
  createSeedRunTraceEmitter,
  SEED_RUN_TRACE_PATTERN,
} from "./seedRunTrace";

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

test("createLiveSeedSession ignores handled retries and diffs reported failures against a run-start baseline", async () => {
  const { db, metrics, sdk } = await createInMemorySdk("live-seed-session");
  try {
    const fingerprint = sdk.identity.signingFingerprint;
    if (!fingerprint) throw new Error("Missing signing fingerprint.");
    sdk.session.setUserId("user-1");

    // Prior cumulative reported failure before the run begins must not fail a later run.
    metrics.begin(fingerprint, createDocumentOperation)("failed");
    metrics.recordReportedFailure(fingerprint, createDocumentOperation);

    const controller = new AbortController();
    const recordedExpected: string[] = [];
    const session = createLiveSeedSession({
      onExpectedFailure: (reason) => recordedExpected.push(reason),
      sdk,
      signal: controller.signal,
    });
    expect(() => session.assertNoFailures()).not.toThrow();

    // A handled retry (e.g., 409 document_sync_state_stale retried silently by
    // the SDK) increments raw HTTP `failed` without reporting a failure and
    // must not abort the seed run.
    metrics.begin(fingerprint, documentSyncOperation)("failed");
    expect(() => session.assertNoFailures()).not.toThrow();

    // Recording an expected handled conflict or verified purge emits the trace
    // callback without creating an allowance that could mask a real failure.
    metrics.begin(fingerprint, createDocumentOperation)("failed");
    session.recordExpectedSeedFailure("verified purge");
    expect(recordedExpected).toEqual(["verified purge"]);
    expect(() => session.assertNoFailures()).not.toThrow();

    // A later unrecovered reported failure on the same endpoint must still throw.
    metrics.recordReportedFailure(fingerprint, createDocumentOperation);
    expect(() => session.assertNoFailures()).toThrow(
      "POST /documents failed 1 time(s)",
    );
  } finally {
    sdk.dispose();
    db.close();
  }
});

test("runBrowserSyncRefusalsSeed writes 17 local fixtures idempotently, refreshes tree, and restores sync", async () => {
  const { db, sdk } = await createInMemorySdk("browser-sync-refusals-local");
  try {
    sdk.session.setOrganizationId("org-personal");
    sdk.session.setSyncEnabled(true);

    const controller = new AbortController();
    const traceLines: string[] = [];
    const first = await runBrowserSyncRefusalsSeed({
      includeRemote: false,
      sdk,
      signal: controller.signal,
      trace: createSeedRunTraceEmitter({
        emit: (line) => traceLines.push(line),
        kind: "sync-refusals",
        runId: 1,
      }),
    });

    expect(first.summary).toContain("17 local fixtures");
    expect(traceLines).toEqual([
      "seed run=1 kind=sync-refusals phase=account-ready",
      "seed run=1 kind=sync-refusals phase=local-fixtures-done",
      "seed run=1 kind=sync-refusals phase=refreshing",
      "seed run=1 kind=sync-refusals summary remote=false collaborator=false fixtures=17",
    ]);
    for (const line of traceLines) {
      expect(line).toMatch(SEED_RUN_TRACE_PATTERN);
    }
    expect(sdk.session.syncEnabled).toBe(true);

    const tree = await openReadyContainerTree(sdk, captureContinuityScope(sdk));
    const names = tree.getSnapshot().nodes.map((node) => node.name);
    expect(names).toContain("Blocked Folder: Foreign Parent");
    expect(names).toContain("Blocked Folder: Path Too Deep");

    const noticeRows = await db.execSql(
      `SELECT kind, refusal_code FROM local_sync_notices`,
    );
    expect(noticeRows).toEqual([
      { kind: "container_move_reverted", refusal_code: "path_too_deep" },
    ]);

    const refusalDocs = await db.execSql(
      `SELECT sync_failure_code FROM documents WHERE sync_failure_code IS NOT NULL`,
    );
    expect(refusalDocs.length).toBe(7);

    const second = await runBrowserSyncRefusalsSeed({
      includeRemote: false,
      sdk,
      signal: controller.signal,
    });
    expect(second.summary).toContain("17 local fixtures");
    expect(sdk.session.syncEnabled).toBe(true);
  } finally {
    sdk.dispose();
    db.close();
  }
});

test("runBrowserSyncRefusalsSeed rejects local-only seeding when viewing a non-personal organization", async () => {
  const { db, sdk } = await createInMemorySdk(
    "browser-sync-refusals-other-org",
  );
  try {
    sdk.session.setContext({
      defaultOrganizationId: "org-personal",
      organizationId: "org-team",
    });

    await expect(
      runBrowserSyncRefusalsSeed({
        includeRemote: false,
        sdk,
        signal: new AbortController().signal,
      }),
    ).rejects.toThrow("Switch back to your personal organization");

    expect(sdk.session.organizationId).toBe("org-team");
  } finally {
    sdk.dispose();
    db.close();
  }
});

test("runBrowserSyncRefusalsSeed aborts mid-run without finishing later writes", async () => {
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

    let caughtError: unknown = null;
    try {
      await runBrowserSyncRefusalsSeed({
        includeRemote: false,
        sdk,
        signal: controller.signal,
      });
    } catch (error) {
      caughtError = error;
    }

    expect(triggeredAbort).toBe(true);
    expect(isSeedAbortError(caughtError)).toBe(true);
    expect(sdk.session.syncEnabled).toBe(true);

    const noticeRows = await db.execSql(`SELECT id FROM local_sync_notices`);
    expect(noticeRows).toEqual([]);
  } finally {
    sdk.dispose();
    db.close();
  }
});

test("runBrowserSyncRefusalsSeed stops on identity change, preserves new org, and restores pane sync preference", async () => {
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
      }
    },
  );
  sdkRef = sdk;
  try {
    sdk.session.setOrganizationId("org-personal");
    sdk.session.setSyncEnabled(true);

    await expect(
      runBrowserSyncRefusalsSeed({
        getConfiguredSyncEnabled: () => true,
        includeRemote: false,
        sdk,
        signal: new AbortController().signal,
      }),
    ).rejects.toThrow("The active signing identity changed during seeding.");

    expect(switchedIdentity).toBe(true);
    expect(sdk.session.organizationId).toBe("org-next-identity");
    // Pane-wide sync preference stayed enabled, so finally must re-enable sync
    // instead of stranding the new identity offline.
    expect(sdk.session.syncEnabled).toBe(true);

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

    await runBrowserSyncRefusalsSeed({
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

test("waitForIdleWithAbort rejects immediately when signal aborts", async () => {
  const controller = new AbortController();
  const neverResolves = new Promise<boolean>(() => {});
  const pending = waitForIdleWithAbort(
    () => neverResolves,
    60_000,
    controller.signal,
  );
  controller.abort();
  let caught: unknown = null;
  try {
    await pending;
  } catch (error) {
    caught = error;
  }
  expect(isSeedAbortError(caught)).toBe(true);
});
