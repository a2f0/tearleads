import { afterEach, expect, test } from "bun:test";
import { openReadyContainerTree } from "@tearleads/app-domain/document-types/continuity/contactsContainer";
import { captureContinuityScope } from "@tearleads/app-domain/document-types/continuity/continuityScope";
import type { SeedProgressUpdate } from "@tearleads/app-domain/providers/seed/seedSession";
import { loadFolderTree } from "@tearleads/app-domain/seed";
import { getOrCreateDomainSyncCoordinator } from "@tearleads/client-sdk";
import {
  listProxiedApiRequests,
  MOCK_SERVER_RESET_TIMEOUT_MS,
  resetMockServer,
  useTestApiAppHandlers,
} from "../../../test/helpers/msw/server";
import {
  createOnlineSeedClient,
  createTestSeedAccounts,
} from "../../../test/helpers/seedAccountClients";
import { runBrowserSyncRefusalsSeed } from "./browserSyncRefusalsSeed";
import { createLiveSeedSession } from "./liveSeedSession";
import { createSeedRunTraceEmitter } from "./seedRunTrace";

afterEach(resetMockServer, MOCK_SERVER_RESET_TIMEOUT_MS);

function isContainerOrDocumentMutation(
  method: string,
  pathname: string,
): boolean {
  if (
    method !== "POST" &&
    method !== "PUT" &&
    method !== "PATCH" &&
    method !== "DELETE"
  ) {
    return false;
  }
  // `POST /containers/parent-lanes/query` is the read-only folder listing query
  // issued by `tree.refresh()`.
  if (method === "POST" && pathname === "/containers/parent-lanes/query") {
    return false;
  }
  return (
    pathname.startsWith("/containers") || pathname.startsWith("/documents")
  );
}

test("runBrowserSyncRefusalsSeed (includeRemote: true and false) keeps all 17 local refusal fixtures inert after online sync resumes", async () => {
  useTestApiAppHandlers();
  const { db, sdk } = await createOnlineSeedClient(
    "browser-sync-refusals-online",
  );
  const coordinator = getOrCreateDomainSyncCoordinator(
    sdk.runtime.input().state.domainScope,
  );

  try {
    const progressUpdates: SeedProgressUpdate[] = [];
    const remoteOutcome = await runBrowserSyncRefusalsSeed({
      getConfiguredSyncEnabled: () => true,
      includeRemote: true,
      onProgress: (update) => progressUpdates.push(update),
      sdk,
      signal: new AbortController().signal,
    });

    expect(remoteOutcome.summary).toContain("17 local fixtures");
    expect(remoteOutcome.details).toContain(
      "Seeded remote Sync Refusals folder, guide note, and Trash fixtures.",
    );
    expect(sdk.session.syncEnabled).toBe(true);

    // Progress totals stay monotonic across remote and local phases (all /8).
    const totals = new Set(
      progressUpdates
        .map((update) => update.total)
        .filter((total): total is number => total !== undefined),
    );
    expect(Array.from(totals)).toEqual([8]);

    const requestsBeforeOnlineSettle = listProxiedApiRequests().length;
    const tree = await openReadyContainerTree(sdk, captureContinuityScope(sdk));
    await tree.refresh();
    expect(await coordinator.waitForIdle({ timeoutMs: 15_000 })).toBe(true);

    // Once sync is back online, none of the 17 local blocked/refusal/recovery
    // fixtures may issue container or document mutation requests.
    const postSeedWrites = listProxiedApiRequests()
      .slice(requestsBeforeOnlineSettle)
      .filter((request) =>
        isContainerOrDocumentMutation(
          request.method,
          new URL(request.url).pathname,
        ),
      );
    expect(postSeedWrites).toEqual([]);

    // All local refusal codes, blocked intents, and the notice survive online sync.
    const refusalDocs = await db.execSql(
      `SELECT sync_failure_code FROM documents WHERE sync_failure_code IS NOT NULL`,
    );
    expect(refusalDocs.length).toBe(7);
    expect(refusalDocs).toContainEqual({
      sync_failure_code: "peer_ownership_terminal",
    });
    const noticeRows = await db.execSql(
      `SELECT kind, refusal_code FROM local_sync_notices`,
    );
    expect(noticeRows).toEqual([
      { kind: "container_move_reverted", refusal_code: "path_too_deep" },
    ]);

    // Local-only rerun on the same online account places fixtures under the
    // existing Sync Refusals folder and issues zero container/document writes.
    const requestsBeforeLocalOnly = listProxiedApiRequests().length;
    const localOnlyOutcome = await runBrowserSyncRefusalsSeed({
      getConfiguredSyncEnabled: () => true,
      includeRemote: false,
      sdk,
      signal: new AbortController().signal,
    });
    expect(localOnlyOutcome.summary).toContain("17 local fixtures");
    expect(localOnlyOutcome.details).toContain(
      "Skipped remote fixtures; placed local refusal fixtures under existing Sync Refusals folder.",
    );
    expect(sdk.session.syncEnabled).toBe(true);

    await tree.refresh();
    expect(await coordinator.waitForIdle({ timeoutMs: 15_000 })).toBe(true);

    const localOnlyWrites = listProxiedApiRequests()
      .slice(requestsBeforeLocalOnly)
      .filter((request) =>
        isContainerOrDocumentMutation(
          request.method,
          new URL(request.url).pathname,
        ),
      );
    expect(localOnlyWrites).toEqual([]);
  } finally {
    sdk.dispose();
    db.close();
  }
}, 30_000);

test("runBrowserSyncRefusalsSeed with a derived collaborator gets Read-Only Shared Refusals shared read-only", async () => {
  useTestApiAppHandlers();
  const { db, sdk } = await createOnlineSeedClient(
    "browser-sync-refusals-collaborator",
  );
  const signal = new AbortController().signal;
  const { accounts, opened } = createTestSeedAccounts(signal);
  const traceLines: string[] = [];
  try {
    const progressUpdates: SeedProgressUpdate[] = [];
    const outcome = await runBrowserSyncRefusalsSeed({
      collaboratorAccounts: accounts,
      getConfiguredSyncEnabled: () => true,
      includeRemote: true,
      onProgress: (update) => progressUpdates.push(update),
      sdk,
      signal,
      trace: createSeedRunTraceEmitter({
        emit: (line) => traceLines.push(line),
        kind: "sync-refusals",
        runId: 1,
      }),
    });

    expect(outcome.details).toContain(
      "A derived collaborator account shared Read-Only Shared Refusals with you read-only.",
    );
    expect(sdk.session.syncEnabled).toBe(true);
    // The collaborator's share is one more step of the same run.
    const totals = new Set(progressUpdates.map((update) => update.total));
    expect(Array.from(totals)).toEqual([9]);
    expect(traceLines).toContain(
      "seed run=1 kind=sync-refusals phase=collaborator-done",
    );
    expect(traceLines).toContain(
      "seed run=1 kind=sync-refusals summary remote=true collaborator=true fixtures=17",
    );
    // The collaborator registered, then signed in to share: each over a
    // database of its own.
    expect(opened.length).toBeGreaterThanOrEqual(2);

    const session = createLiveSeedSession({ sdk, signal });
    const ownerOrganizationId = sdk.session.organizationId;
    const { memberships } = await loadFolderTree(session);
    const collaborator = memberships.filter(
      ({ organizationId }) => organizationId !== ownerOrganizationId,
    );
    expect(collaborator).toHaveLength(1);
    const { nodes } = await loadFolderTree(session, {
      organizationId: collaborator[0]?.organizationId,
    });
    const shared = nodes.filter(
      ({ name }) => name === "Read-Only Shared Refusals",
    );
    expect(shared).toHaveLength(1);
    expect(shared[0]?.effectiveAccessLevel).toBe("read");
  } finally {
    sdk.dispose();
    db.close();
  }
}, 60_000);
