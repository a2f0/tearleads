import { afterEach, expect, test } from "bun:test";
import { openReadyContainerTree } from "@tearleads/app-domain/document-types/continuity/contactsContainer";
import { captureContinuityScope } from "@tearleads/app-domain/document-types/continuity/continuityScope";
import { APP_DOCUMENT_PROJECTOR_DEFINITIONS } from "@tearleads/app-domain/document-types/projectors";
import type { SeedProgressUpdate } from "@tearleads/app-domain/providers/seed/seedSession";
import { PROVISIONED_SYSTEM_CONTAINER_SPECS } from "@tearleads/app-domain/provisionedSystemContainers";
import {
  createMemoryBlobStore,
  getOrCreateDomainSyncCoordinator,
  LEGAL_TERMS_VERSION,
  Tearleads,
} from "@tearleads/client-sdk";
import {
  generateKemSeedAndKeyPair,
  generateSigningSeedAndKeyPair,
} from "@tearleads/crypto";
import { createTestExecSql } from "@tearleads/test-utils";
import {
  listProxiedApiRequests,
  MOCK_SERVER_RESET_TIMEOUT_MS,
  resetMockServer,
  useTestApiAppHandlers,
} from "../../../test/helpers/msw/server";
import { runBrowserSyncRefusalsSeed } from "./browserSeedExecution";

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

async function createOnlineSeedClient(id: string) {
  const db = await createTestExecSql(id);
  const sdk = new Tearleads({
    apiBaseUrl: "http://localhost:3001",
    blobStore: createMemoryBlobStore(),
    database: {
      client: {
        async exec({ bind, rowMode, sql }) {
          return {
            rows: await db.execSql(
              sql,
              bind,
              rowMode ? { rowMode } : undefined,
            ),
          };
        },
      },
      id,
    },
    documentProjectors: APP_DOCUMENT_PROJECTOR_DEFINITIONS,
    logger: { log: () => undefined, logError: () => undefined },
    online: true,
    provisionedSystemContainers: PROVISIONED_SYSTEM_CONTAINER_SPECS,
  });
  await sdk.identity.setKeyPairs({
    encapsulationKeyPair: generateKemSeedAndKeyPair(),
    signingKeyPair: generateSigningSeedAndKeyPair(),
  });
  await sdk.session.bootstrapLocalRootContainer();
  const registered = await sdk.session.registerIdentity({
    acceptedLegalTermsVersion: LEGAL_TERMS_VERSION,
  });
  if (
    !registered ||
    "status" in registered ||
    !(await sdk.session.login(registered.challenge))
  ) {
    sdk.dispose();
    db.close();
    throw new Error("Test client registration or login failed");
  }
  return { db, sdk };
}

test("runBrowserSyncRefusalsSeed (includeRemote: true and false) keeps all 16 local refusal fixtures inert after online sync resumes", async () => {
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

    expect(remoteOutcome.summary).toContain("16 local fixtures");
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

    // Once sync is back online, none of the 16 local blocked/refusal/recovery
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
    expect(refusalDocs.length).toBe(6);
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
    expect(localOnlyOutcome.summary).toContain("16 local fixtures");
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
