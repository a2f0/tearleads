import { afterEach, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initializeApiDatabase, routeApp } from "@tearleads/api/test-runtime";
import {
  APP_DOCUMENT_PROJECTOR_DEFINITIONS,
  captureContinuityScope,
  openReadyContainerTree,
} from "@tearleads/app-domain/continuity";
import {
  createMemoryBlobStore,
  getOrCreateDomainSyncCoordinator,
  restoreLocalBackupFromSource,
  Tearleads,
} from "@tearleads/client-sdk";
import { openBackupFileSource } from "./backupFileIo";
import { runCli } from "./cli";
import { serveCliTestApi, testContext } from "./cli.testUtils";
import { loadFolderTree } from "./folderTree";
import { openLocalDatabase } from "./localDatabase";
import { registerCliTestAccount } from "./registerCliAccount.testUtils";
import { withSession } from "./session";

let apiBaseUrl = "";
const requests: string[] = [];
const temporaryDirs: string[] = [];

function createTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "tearleads-seed-refusals-"));
  temporaryDirs.push(dir);
  return dir;
}

beforeAll(async () => {
  await initializeApiDatabase();
  const server = serveCliTestApi((request) => {
    const { pathname } = new URL(request.url);
    requests.push(`${request.method} ${pathname}`);
    return routeApp.fetch(request);
  });
  apiBaseUrl = server.url.origin;
});

afterEach(() => {
  for (const dir of temporaryDirs.splice(0)) {
    rmSync(dir, { force: true, recursive: true });
  }
});

async function inspectRemoteRefusalFixtures(
  seedPhrase: string,
  account: {
    readonly organizationId: string;
    readonly rootContainerId: string;
  },
) {
  return withSession(
    {
      apiBaseUrl,
      documentProjectors: APP_DOCUMENT_PROJECTOR_DEFINITIONS,
      recoveryKey: seedPhrase,
    },
    async (session) => {
      const { memberships, nodes } = await loadFolderTree(session);
      const personalFolders = nodes.filter(
        (node) => node.organizationId === account.organizationId,
      );
      const syncRefusalsFolders = personalFolders.filter(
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
      const trashedSubfolders = personalFolders.filter(
        (node) =>
          node.parentId === trashFolder?.id &&
          node.name === "Trashed Refusal Folder",
      );
      const syncRefusalsGuideDocs = syncRefusalsFolders[0]
        ? ((await session.sdk.containerContents.discoverContainerDocuments(
            syncRefusalsFolders[0].id,
          )) ?? [])
        : [];

      const collaboratorMemberships = memberships.filter(
        (membership) => membership.organizationId !== account.organizationId,
      );
      let readOnlySharedFolderCount = 0;
      let readOnlySharedFolder: {
        readonly effectiveAccessLevel: string;
        readonly id: string;
        readonly name: string;
      } | null = null;
      let readOnlySharedDocCount = 0;
      const collaboratorMembership = collaboratorMemberships[0];
      if (collaboratorMembership) {
        const sharedTree = await loadFolderTree(session, {
          organizationId: collaboratorMembership.organizationId,
        });
        const sharedFolders = sharedTree.nodes.filter(
          (node) =>
            node.organizationId === collaboratorMembership.organizationId &&
            node.name === "Read-Only Shared Refusals",
        );
        readOnlySharedFolderCount = sharedFolders.length;
        const folder = sharedFolders[0];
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
        collaboratorOrgCount: collaboratorMemberships.length,
        personalFolderNames: personalFolders.map((node) => node.name),
        readOnlySharedDocCount,
        readOnlySharedFolder,
        readOnlySharedFolderCount,
        syncRefusalsFolderCount: syncRefusalsFolders.length,
        syncRefusalsFolderId: syncRefusalsFolders[0]?.id ?? null,
        syncRefusalsGuideDocCount: syncRefusalsGuideDocs.length,
        trashedSubfolderCount: trashedSubfolders.length,
      };
    },
  );
}

async function readLocalRefusalSurfaces(
  sdk: Tearleads,
  input: {
    readonly accessibleOrganizationIds: readonly string[];
    readonly currentOrganizationId: string;
  },
) {
  const execSql = sdk.database.requireExecSql("inspect-refusals-backup");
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
}

function assertAllRefusalFixturesPresent(
  snapshot: Awaited<ReturnType<typeof readLocalRefusalSurfaces>>,
) {
  expect(snapshot.recoverySummary).toEqual({
    activeOrgItemCount: 1,
    detachedOrgItemCount: 4,
    noticeCount: 0,
    orphanedDocumentCount: 3,
    pendingFolderMoveCount: 1,
    retainedFolderCount: 1,
    totalCount: 5,
  });
  expect(snapshot.recoveryFolders).toEqual([
    expect.objectContaining({
      name: "Former Team Retained Folder",
      pendingUpdateCount: 1,
    }),
  ]);
  expect(snapshot.recoveryFolderMoveIds).toHaveLength(1);

  const pendingCodes = new Set<string>(
    snapshot.pendingWrites
      .map((item) => item.primaryRefusalCode)
      .filter((code): code is NonNullable<typeof code> => code !== null),
  );
  for (const expectedCode of [
    "remotely_purged",
    "write_access_denied",
    "two_factor_required",
    "request_too_large",
    "rekey_attempts_exhausted",
    "peer_ownership_terminal",
    "incoming_update_quarantined",
    "move_access_denied",
    "move_partially_applied",
    "destination_deleted",
    "foreign_container_create",
    "path_too_deep",
  ]) {
    expect(pendingCodes.has(expectedCode)).toBe(true);
  }

  expect(snapshot.quarantinedSyncState).toMatchObject({
    category: "sync-problem",
    pendingUpdateCount: 0,
    refusalCode: "incoming_update_quarantined",
    status: "error",
  });
  expect(snapshot.quarantinedInfo?.local).toMatchObject({
    peerPreemptionCount: 1,
    syncCategory: "sync-problem",
    syncFailureCode: "incoming_update_quarantined",
    syncStatus: "error",
    voidUpdateCount: 2,
  });
}

async function restoreAndRunLiveOnlineSync(
  archivePath: string,
  input: {
    readonly accessibleOrganizationIds: readonly string[];
    readonly currentOrganizationId: string;
    readonly seedPhrase: string;
    readonly syncRefusalsFolderId: string;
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
    const execSql = sdk.database.requireExecSql("restore-and-sync-refusals");
    await restoreLocalBackupFromSource({
      blobStore,
      execSql,
      securityIncidents: sdk.securityIncidents,
      source: opened.source,
    });
    const beforeSync = await readLocalRefusalSurfaces(sdk, input);

    // Sign in online and run a full structural + document discovery + sync
    // pass, recording every API request to prove seeded fixtures stay inert.
    await sdk.identity.importSeedPhrase(input.seedPhrase);
    const requestStart = requests.length;
    expect(await sdk.session.login()).toBe(true);
    try {
      const tree = await openReadyContainerTree(
        sdk,
        captureContinuityScope(sdk),
      );
      expect(await tree.refresh()).toBe(true);
      await sdk.containerContents.discoverContainerDocuments(
        input.syncRefusalsFolderId,
      );
      const coordinator = getOrCreateDomainSyncCoordinator(
        sdk.runtime.input().state.domainScope,
      );
      expect(await coordinator.waitForIdle({ timeoutMs: 30_000 })).toBe(true);
    } finally {
      await sdk.session.logoutRemote();
    }
    const syncRequests = requests.slice(requestStart);
    const afterSync = await readLocalRefusalSurfaces(sdk, input);
    return { afterSync, beforeSync, syncRequests };
  } finally {
    await opened.close();
    sdk.dispose();
    database.close();
  }
}

async function runSeedCli(
  cli: ReturnType<typeof testContext>,
  archivePath: string,
  extra: readonly string[] = ["--accept-terms"],
) {
  cli.output.stdout.length = 0;
  cli.output.stderr.length = 0;
  return runCli(
    [
      "seed-sync-refusals",
      archivePath,
      "--key-stdin",
      "--api-url",
      apiBaseUrl,
      "--no-password",
      ...extra,
    ],
    cli.context,
  );
}

test("seed-sync-refusals seeds live remote fixtures and exports a .tbu archive whose 16 local fixtures stay inert during online sync", async () => {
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

  expect(await runSeedCli(cli, archivePath)).toBe(0);
  expect(statSync(archivePath).mode & 0o777).toBe(0o600);
  expect(cli.output.stdout.join("\n")).toContain(
    "Seeded remote refusal fixtures:",
  );
  expect(cli.output.stdout.join("\n")).toContain(
    "Seeded 16 local refusal/recovery fixtures",
  );
  expect(cli.output.stdout.join("\n")).toContain("local_sync_notices");

  const remoteState = await inspectRemoteRefusalFixtures(
    account.seedPhrase,
    account,
  );
  expect(remoteState.syncRefusalsFolderCount).toBe(1);
  expect(remoteState.syncRefusalsGuideDocCount).toBe(1);
  expect(remoteState.trashedSubfolderCount).toBe(1);
  expect(remoteState.collaboratorOrgCount).toBe(1);
  expect(remoteState.readOnlySharedFolderCount).toBe(1);
  expect(remoteState.readOnlySharedFolder).toMatchObject({
    effectiveAccessLevel: "read",
    name: "Read-Only Shared Refusals",
  });
  expect(remoteState.readOnlySharedDocCount).toBe(1);
  // Prove the seeding run itself never leaked local-only fixtures to the API.
  expect(
    remoteState.personalFolderNames.some(
      (name) =>
        name.startsWith("Blocked Folder:") ||
        name === "Former Team Retained Folder" ||
        name === "Detached Pending Folder Move",
    ),
  ).toBe(false);

  // Restore into a fresh SDK and run a live online sync pass. This guards the
  // SDK inertness invariants (unavailable moves, document_id=NULL under held
  // path_too_deep creates, and listed foreign_container_create adoption).
  const { afterSync, beforeSync, syncRequests } =
    await restoreAndRunLiveOnlineSync(archivePath, {
      accessibleOrganizationIds: remoteState.accessibleOrganizationIds,
      currentOrganizationId: account.organizationId,
      seedPhrase: account.seedPhrase,
      syncRefusalsFolderId: remoteState.syncRefusalsFolderId ?? "",
    });

  assertAllRefusalFixturesPresent(beforeSync);
  assertAllRefusalFixturesPresent(afterSync);

  // Confirm no synthetic container or document writes were sent to the server
  // (read-only batch `POST .../query` endpoints are expected during refresh).
  const mutatingDataRequests = syncRequests.filter((entry) => {
    const [method = "", path = ""] = entry.split(" ");
    const isMutation =
      (method === "POST" && !path.endsWith("/query")) ||
      method === "PUT" ||
      method === "PATCH" ||
      method === "DELETE";
    return (
      isMutation &&
      (path.startsWith("/containers") || path.startsWith("/documents"))
    );
  });
  expect(mutatingDataRequests).toEqual([]);
}, 90_000);

test("seed-sync-refusals reruns idempotently with --force, supports --skip-remote, and keeps saved-identity runs ephemeral", async () => {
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

  expect(await runSeedCli(cli, archivePath)).toBe(0);

  // Refuses overwriting an existing archive without --force.
  expect(await runSeedCli(cli, archivePath)).toBe(1);
  expect(cli.output.stderr[0]).toContain("already exists");

  // Rerunning with --force leaves remote fixtures deduplicated and idempotent.
  expect(
    await runSeedCli(cli, archivePath, ["--accept-terms", "--force"]),
  ).toBe(0);

  const afterRerun = await inspectRemoteRefusalFixtures(
    account.seedPhrase,
    account,
  );
  expect(afterRerun.syncRefusalsFolderCount).toBe(1);
  expect(afterRerun.syncRefusalsGuideDocCount).toBe(1);
  expect(afterRerun.trashedSubfolderCount).toBe(1);
  expect(afterRerun.collaboratorOrgCount).toBe(1);
  expect(afterRerun.readOnlySharedFolderCount).toBe(1);
  expect(afterRerun.readOnlySharedDocCount).toBe(1);

  // --skip-remote exports all 16 local fixtures without re-seeding remote state.
  const localOnlyPath = join(outDir, "local-only.tbu");
  expect(await runSeedCli(cli, localOnlyPath, ["--skip-remote"])).toBe(0);
  expect(cli.output.stdout.join("\n")).toContain(
    "Skipped remote refusal fixtures (--skip-remote)",
  );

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
}, 90_000);
