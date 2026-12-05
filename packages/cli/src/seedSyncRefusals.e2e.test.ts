import { afterEach, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initializeApiDatabase, routeApp } from "@tearleads/api/test-runtime";
import {
  createMemoryBlobStore,
  restoreLocalBackupFromSource,
  Tearleads,
} from "@tearleads/client-sdk";
import { APP_DOCUMENT_PROJECTOR_DEFINITIONS } from "app/continuity";
import { openBackupFileSource } from "./backupFileIo";
import { runCli } from "./cli";
import { serveCliTestApi, testContext } from "./cli.testUtils";
import { loadFolderTree } from "./folderTree";
import { openLocalDatabase } from "./localDatabase";
import { registerCliTestAccount } from "./registerCliAccount.testUtils";
import { withSession } from "./session";

let apiBaseUrl = "";
const temporaryDirs: string[] = [];

function createTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "tearleads-seed-refusals-"));
  temporaryDirs.push(dir);
  return dir;
}

beforeAll(async () => {
  await initializeApiDatabase();
  const server = serveCliTestApi((request) => routeApp.fetch(request));
  apiBaseUrl = server.url.origin;
});

afterEach(() => {
  for (const dir of temporaryDirs.splice(0)) {
    rmSync(dir, { force: true, recursive: true });
  }
});

async function inspectRestoredArchive(
  archivePath: string,
  input: {
    readonly accessibleOrganizationIds: readonly string[];
    readonly currentOrganizationId: string;
  },
) {
  const database = await openLocalDatabase();
  const blobStore = createMemoryBlobStore();
  const sdk = new Tearleads({
    apiBaseUrl,
    blobStoreFactory: () => blobStore,
    database: { client: database.client, id: crypto.randomUUID() },
    documentProjectors: APP_DOCUMENT_PROJECTOR_DEFINITIONS,
    identityProvisioning: "manual",
    logger: { log: () => undefined, logError: () => undefined },
  });
  const opened = await openBackupFileSource(archivePath);
  try {
    const execSql = sdk.database.requireExecSql("inspect-refusals-backup");
    await restoreLocalBackupFromSource({
      blobStore,
      execSql,
      securityIncidents: sdk.securityIncidents,
      source: opened.source,
    });
    const queries = sdk.containerContents.documentQueries();
    const recoverySummary = await queries.getRecoverySummary({
      accessibleOrganizationIds: input.accessibleOrganizationIds,
      currentOrganizationId: input.currentOrganizationId,
    });
    const recoveryFolders = await queries.listRecoveryFolders({
      accessibleOrganizationIds: input.accessibleOrganizationIds,
      currentOrganizationId: input.currentOrganizationId,
    });
    const recoveryFolderMoveIds = await queries.listRecoveryFolderMoveIds({
      accessibleOrganizationIds: input.accessibleOrganizationIds,
      currentOrganizationId: input.currentOrganizationId,
    });
    const pendingWrites = await queries.listPendingWrites();
    const quarantinedRows = await execSql(
      `SELECT local_id FROM documents
       WHERE app_kind = 'documents' AND sync_failure_code = 'incoming_update_quarantined'`,
    );
    const quarantinedLocalId = quarantinedRows[0]
      ? String(Reflect.get(quarantinedRows[0], "local_id") ?? "")
      : "";
    const quarantinedInfo = quarantinedLocalId
      ? await sdk.containerContents.loadDocumentInfo({
          localId: quarantinedLocalId,
          remoteInfoMode: "never",
        })
      : null;
    const quarantinedSyncState = quarantinedLocalId
      ? await queries.loadDocumentSyncState(quarantinedLocalId)
      : null;
    return {
      pendingWrites,
      quarantinedInfo,
      quarantinedSyncState,
      recoveryFolderMoveIds,
      recoveryFolders,
      recoverySummary,
    };
  } finally {
    await opened.close();
    sdk.dispose();
    database.close();
  }
}

test("seed-sync-refusals seeds live remote fixtures, exports a restorable .tbu archive with all 15 local refusal/recovery states, and reruns idempotently", async () => {
  const account = await registerCliTestAccount(apiBaseUrl);
  const outDir = createTempDir();
  const dataDir = createTempDir();
  const archivePath = join(outDir, "sync-refusals.tbu");

  const cli = testContext({
    apiBaseUrl,
    dataDir,
    recoveryKey: account.seedPhrase,
    stdinIsTerminal: false,
  });

  const firstRun = await runCli(
    [
      "seed-sync-refusals",
      archivePath,
      "--key-stdin",
      "--api-url",
      apiBaseUrl,
      "--no-password",
      "--accept-terms",
    ],
    cli.context,
  );
  expect(firstRun).toBe(0);
  expect(statSync(archivePath).mode & 0o777).toBe(0o600);
  expect(cli.output.stdout.join("\n")).toContain(
    "Seeded remote refusal fixtures:",
  );
  expect(cli.output.stdout.join("\n")).toContain(
    "Seeded 15 local refusal/recovery fixtures",
  );
  expect(cli.output.stdout.join("\n")).toContain("local_sync_notices");

  // Confirm live remote fixtures from a fresh online session.
  const remoteState = await withSession(
    {
      apiBaseUrl,
      documentProjectors: APP_DOCUMENT_PROJECTOR_DEFINITIONS,
      recoveryKey: account.seedPhrase,
    },
    async (session) => {
      const { memberships, nodes } = await loadFolderTree(session);
      const personalFolders = nodes.filter(
        (node) => node.organizationId === account.organizationId,
      );
      const syncRefusalsFolder = personalFolders.find(
        (node) =>
          node.parentId === account.rootContainerId &&
          node.name === "Sync Refusals",
      );
      const trashFolder = personalFolders.find(
        (node) =>
          node.parentId === account.rootContainerId &&
          node.systemSlot !== null &&
          node.name === "Trash",
      );
      const trashedSubfolder = personalFolders.find(
        (node) =>
          node.parentId === trashFolder?.id &&
          node.name === "Trashed Refusal Folder",
      );

      const collaboratorMembership = memberships.find(
        (membership) => membership.organizationId !== account.organizationId,
      );
      let readOnlySharedFolder: {
        readonly effectiveAccessLevel: string;
        readonly id: string;
        readonly name: string;
      } | null = null;
      let readOnlySharedDocCount = 0;
      if (collaboratorMembership) {
        const sharedTree = await loadFolderTree(session, {
          organizationId: collaboratorMembership.organizationId,
        });
        const folder = sharedTree.nodes.find(
          (node) =>
            node.organizationId === collaboratorMembership.organizationId &&
            node.name === "Read-Only Shared Refusals",
        );
        if (folder) {
          readOnlySharedFolder = {
            effectiveAccessLevel: folder.effectiveAccessLevel ?? "",
            id: folder.id,
            name: folder.name,
          };
          const docs =
            await session.sdk.containerContents.discoverContainerDocuments(
              folder.id,
            );
          readOnlySharedDocCount = docs?.length ?? 0;
        }
      }

      return {
        accessibleOrganizationIds: memberships.map(
          (membership) => membership.organizationId,
        ),
        readOnlySharedDocCount,
        readOnlySharedFolder,
        syncRefusalsFolderId: syncRefusalsFolder?.id ?? null,
        trashedSubfolderId: trashedSubfolder?.id ?? null,
      };
    },
  );

  expect(remoteState.syncRefusalsFolderId).not.toBeNull();
  expect(remoteState.trashedSubfolderId).not.toBeNull();
  expect(remoteState.readOnlySharedFolder).toMatchObject({
    effectiveAccessLevel: "read",
    name: "Read-Only Shared Refusals",
  });
  expect(remoteState.readOnlySharedDocCount).toBe(1);

  // Restore the exported .tbu archive into a brand-new SQLite database and
  // confirm every refusal and recovery surface reads back cleanly.
  const restored = await inspectRestoredArchive(archivePath, {
    accessibleOrganizationIds: remoteState.accessibleOrganizationIds,
    currentOrganizationId: account.organizationId,
  });

  expect(restored.recoverySummary).toEqual({
    activeOrgItemCount: 2,
    detachedOrgItemCount: 3,
    noticeCount: 0,
    orphanedDocumentCount: 3,
    pendingFolderMoveCount: 1,
    retainedFolderCount: 1,
    totalCount: 5,
  });
  expect(restored.recoveryFolders).toEqual([
    expect.objectContaining({
      name: "Former Team Retained Folder",
      pendingUpdateCount: 1,
    }),
  ]);
  expect(restored.recoveryFolderMoveIds).toHaveLength(1);

  const pendingCodes = new Set<string>(
    restored.pendingWrites
      .map((item) => item.primaryRefusalCode)
      .filter((code): code is NonNullable<typeof code> => code !== null),
  );
  for (const expectedCode of [
    "remotely_purged",
    "write_access_denied",
    "two_factor_required",
    "request_too_large",
    "rekey_attempts_exhausted",
    "move_access_denied",
    "move_partially_applied",
    "destination_deleted",
    "foreign_container_create",
    "path_too_deep",
  ]) {
    expect(pendingCodes.has(expectedCode)).toBe(true);
  }

  expect(restored.quarantinedSyncState).toMatchObject({
    category: "sync-problem",
    pendingUpdateCount: 0,
    refusalCode: "incoming_update_quarantined",
    status: "error",
  });
  expect(restored.quarantinedInfo?.local).toMatchObject({
    peerPreemptionCount: 1,
    syncCategory: "sync-problem",
    syncFailureCode: "incoming_update_quarantined",
    syncStatus: "error",
    voidUpdateCount: 2,
  });

  // Refuses overwriting an existing archive without --force.
  cli.output.stderr.length = 0;
  expect(
    await runCli(
      [
        "seed-sync-refusals",
        archivePath,
        "--key-stdin",
        "--api-url",
        apiBaseUrl,
        "--no-password",
        "--accept-terms",
      ],
      cli.context,
    ),
  ).toBe(1);
  expect(cli.output.stderr[0]).toContain("already exists");

  // Rerunning with --force is idempotent and overwrites cleanly.
  cli.output.stdout.length = 0;
  cli.output.stderr.length = 0;
  expect(
    await runCli(
      [
        "seed-sync-refusals",
        archivePath,
        "--key-stdin",
        "--api-url",
        apiBaseUrl,
        "--no-password",
        "--accept-terms",
        "--force",
      ],
      cli.context,
    ),
  ).toBe(0);

  // --skip-remote exports all 15 local fixtures without re-seeding remote state.
  const localOnlyPath = join(outDir, "local-only.tbu");
  cli.output.stdout.length = 0;
  cli.output.stderr.length = 0;
  expect(
    await runCli(
      [
        "seed-sync-refusals",
        localOnlyPath,
        "--key-stdin",
        "--api-url",
        apiBaseUrl,
        "--no-password",
        "--skip-remote",
      ],
      cli.context,
    ),
  ).toBe(0);
  expect(cli.output.stdout.join("\n")).toContain(
    "Skipped remote refusal fixtures (--skip-remote)",
  );
  const localOnlyRestored = await inspectRestoredArchive(localOnlyPath, {
    accessibleOrganizationIds: remoteState.accessibleOrganizationIds,
    currentOrganizationId: account.organizationId,
  });
  expect(localOnlyRestored.recoverySummary.totalCount).toBe(5);

  // Even when invoked with a saved identity, seed-sync-refusals stays
  // ephemeral and never writes synthetic rows to the persistent local store.
  const savedDataDir = createTempDir();
  const savedCli = testContext({
    apiBaseUrl,
    dataDir: savedDataDir,
    recoveryKey: account.seedPhrase,
  });
  expect(await runCli(["login"], savedCli.context)).toBe(0);
  const savedArchivePath = join(outDir, "saved-identity.tbu");
  expect(
    await runCli(
      [
        "seed-sync-refusals",
        savedArchivePath,
        "--no-password",
        "--skip-remote",
      ],
      savedCli.context,
    ),
  ).toBe(0);
  expect(statSync(savedArchivePath).mode & 0o777).toBe(0o600);
  savedCli.output.stdout.length = 0;
  expect(await runCli(["storage", "status"], savedCli.context)).toBe(0);
  expect(savedCli.output.stdout.join("\n")).toContain(
    "No production local data is saved.",
  );
}, 120_000);
