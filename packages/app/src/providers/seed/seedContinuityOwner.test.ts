import { afterEach, expect, test } from "bun:test";
import { openReadyContainerTree } from "@tearleads/app-domain/document-types/continuity/contactsContainer";
import type { ContinuityAssetReader } from "@tearleads/app-domain/document-types/continuity/continuityAssets";
import { captureContinuityScope } from "@tearleads/app-domain/document-types/continuity/continuityScope";
import type { SeedProgressUpdate } from "@tearleads/app-domain/providers/seed/seedSession";
import { getOrCreateDomainSyncCoordinator } from "@tearleads/client-sdk";
import { createIdentitySeedPhrase, sha256Hex } from "@tearleads/crypto";
import { createTestExecSql } from "@tearleads/test-utils";
import { createHeadlessApiClient } from "../../../test/helpers/headlessApiClient";
import {
  MOCK_SERVER_RESET_TIMEOUT_MS,
  resetMockServer,
  useTestApiAppHandlers,
} from "../../../test/helpers/msw/server";
import { runBrowserContinuitySeed } from "./browserSeedExecution";

afterEach(resetMockServer, MOCK_SERVER_RESET_TIMEOUT_MS);

function createSyntheticContinuityReader(): ContinuityAssetReader {
  const encoder = new TextEncoder();
  const seedSpec = {
    contacts: [
      {
        fields: { firstName: "Elena", lastName: "Vance" },
        id: "elena",
      },
    ],
    folders: [
      {
        grants: [{ access: "write", group: "Family" }],
        name: "Family",
        notes: [{ text: "Family Plan\nGrocery list and weekend schedule." }],
      },
      {
        grants: [{ access: "read", group: "Family" }],
        name: "Family Archive",
        notes: [{ text: "Archive Note\nSaved reference notes." }],
      },
    ],
    groups: [{ members: ["elena"], name: "Family" }],
    identitySeedPhrase: createIdentitySeedPhrase(),
    notes: [{ text: "Welcome Note\nSeeded in the browser." }],
    schemaVersion: 7,
  };

  const files: Record<string, Uint8Array<ArrayBuffer>> = {
    "tearleads/expectations.json": new Uint8Array(
      encoder.encode(JSON.stringify({})),
    ),
    "tearleads/seed.json": new Uint8Array(
      encoder.encode(JSON.stringify(seedSpec)),
    ),
  };
  const manifest = {
    files: Object.entries(files).map(([path, bytes]) => ({
      bytes: bytes.length,
      path,
      sha256: sha256Hex(bytes),
    })),
  };
  files["manifest.json"] = new Uint8Array(
    encoder.encode(JSON.stringify(manifest)),
  );

  return async (relativePath) => {
    const bytes = files[relativePath];
    if (!bytes) {
      throw new Error(`Missing synthetic Continuity asset: ${relativePath}`);
    }
    return new Uint8Array(bytes);
  };
}

test("runBrowserContinuitySeed seeds documents and folders, shares with peer idempotently, and respects moved folders", async () => {
  useTestApiAppHandlers();
  const ownerDb = await createTestExecSql("continuity-seed-owner");
  const peerDb = await createTestExecSql("continuity-seed-peer");
  const owner = await createHeadlessApiClient(
    ownerDb.execSql,
    "continuity-seed-owner",
  );
  const peer = await createHeadlessApiClient(
    peerDb.execSql,
    "continuity-seed-peer",
  );

  try {
    const peerUserId = peer.session.userId;
    if (!peerUserId) throw new Error("Peer registration did not finish");
    await owner.userIdentities.verifyLink(
      await peer.userIdentities.createLink("http://localhost:3000"),
    );

    const assetReader = createSyntheticContinuityReader();
    const progressUpdates: SeedProgressUpdate[] = [];
    const first = await runBrowserContinuitySeed({
      assetReader,
      continuityAssetsUrl: "/continuity",
      onProgress: (update) => progressUpdates.push(update),
      peerLabel: "Peer 2",
      sdk: owner,
      shareFoldersWithUserId: peerUserId,
      signal: new AbortController().signal,
    });

    expect(first.summary).toBe(
      "Seeded Continuity dataset (2 documents, 2 folders).",
    );
    expect(first.details).toContain(
      "Synced 2 root documents (contacts, notes, and files).",
    );
    expect(first.details).toContain("Seeded 2 folders with 2 notes, 0 files.");
    expect(first.details).toContain(
      "Added Peer 2 to this workspace's Members group.",
    );
    expect(first.details).toContain("Shared 2 folders with Peer 2.");

    const numericProgress = progressUpdates.filter(
      (update) => update.completed !== undefined && update.total !== undefined,
    );
    expect(numericProgress.length).toBeGreaterThan(0);
    expect(numericProgress.at(-1)?.completed).toBe(
      numericProgress.at(-1)?.total,
    );

    const tree = await openReadyContainerTree(
      owner,
      captureContinuityScope(owner),
    );
    const familyNode = tree
      .getSnapshot()
      .nodes.find((node) => node.name === "Family");
    const archiveNode = tree
      .getSnapshot()
      .nodes.find((node) => node.name === "Family Archive");
    if (!familyNode || !archiveNode) {
      throw new Error("Expected seeded folders to exist in container tree.");
    }

    const familyInfo = await owner.containerContents.loadContainerInfo({
      containerId: familyNode.id,
      remoteInfoMode: "always",
    });
    expect(
      familyInfo.remoteInfo?.grants.some(
        (grant) =>
          grant.subjectType === "user" &&
          grant.subjectId === peerUserId &&
          grant.accessLevel === "write",
      ),
    ).toBe(true);

    const archiveInfo = await owner.containerContents.loadContainerInfo({
      containerId: archiveNode.id,
      remoteInfoMode: "always",
    });
    expect(
      archiveInfo.remoteInfo?.grants.some(
        (grant) =>
          grant.subjectType === "user" &&
          grant.subjectId === peerUserId &&
          grant.accessLevel === "read",
      ),
    ).toBe(true);

    // Second run is idempotent: grants already exist so sharedFolders is 0.
    const second = await runBrowserContinuitySeed({
      assetReader,
      continuityAssetsUrl: "/continuity",
      peerLabel: "Peer 2",
      sdk: owner,
      shareFoldersWithUserId: peerUserId,
      signal: new AbortController().signal,
    });
    expect(second.summary).toBe(
      "Seeded Continuity dataset (2 documents, 2 folders).",
    );
    expect(second.details.some((line) => line.startsWith("Added "))).toBe(
      false,
    );
    expect(second.details.some((line) => line.startsWith("Shared "))).toBe(
      false,
    );

    // Moving a seeded folder under another folder leaves it untouched on rerun.
    const moved = await tree.moveContainer(archiveNode.id, familyNode.id);
    expect(moved?.parentId).toBe(familyNode.id);
    const coordinator = getOrCreateDomainSyncCoordinator(
      owner.runtime.input().state.domainScope,
    );
    expect(await coordinator.waitForIdle({ timeoutMs: 15_000 })).toBe(true);

    const third = await runBrowserContinuitySeed({
      assetReader,
      continuityAssetsUrl: "/continuity",
      peerLabel: "Peer 2",
      sdk: owner,
      shareFoldersWithUserId: peerUserId,
      signal: new AbortController().signal,
    });
    expect(third.summary).toBe(
      "Seeded Continuity dataset (2 documents, 1 folder).",
    );
    expect(third.details).toContain("Left 1 moved seeded folder unchanged.");
  } finally {
    owner.dispose();
    peer.dispose();
    ownerDb.close();
    peerDb.close();
  }
}, 30_000);

test("runBrowserContinuitySeed succeeds when document sync retries a 409 document_sync_state_stale conflict", async () => {
  useTestApiAppHandlers();
  const ownerDb = await createTestExecSql("continuity-seed-stale-sync");
  const owner = await createHeadlessApiClient(
    ownerDb.execSql,
    "continuity-seed-stale-sync",
  );
  const originalFetch = globalThis.fetch;
  let injectedStaleSync = false;
  globalThis.fetch = (async (input, init) => {
    const url =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.href
          : input.url;
    const method = (
      init?.method ?? (input instanceof Request ? input.method : "GET")
    ).toUpperCase();
    if (
      !injectedStaleSync &&
      method === "POST" &&
      /\/documents\/[^/]+\/sync$/u.test(new URL(url).pathname)
    ) {
      injectedStaleSync = true;
      return new Response(
        JSON.stringify({
          code: "document_sync_state_stale",
          error: "Document access state is stale",
        }),
        {
          headers: { "Content-Type": "application/json" },
          status: 409,
        },
      );
    }
    return originalFetch(input, init);
  }) as typeof fetch;

  try {
    const outcome = await runBrowserContinuitySeed({
      assetReader: createSyntheticContinuityReader(),
      continuityAssetsUrl: "/continuity",
      sdk: owner,
      signal: new AbortController().signal,
    });
    expect(outcome.summary).toBe(
      "Seeded Continuity dataset (2 documents, 2 folders).",
    );
    expect(injectedStaleSync).toBe(true);
    const fingerprint = owner.identity.signingFingerprint;
    const syncEndpoint = owner.apiRequests
      .getSnapshot(fingerprint)
      .endpoints.find(
        (row) =>
          row.method === "POST" && row.path === "/documents/{documentId}/sync",
      );
    // Raw HTTP telemetry still records the 409 attempt, while reported
    // failures stay empty because the SDK handled and retried it cleanly.
    expect(syncEndpoint?.failed).toBeGreaterThanOrEqual(1);
    expect(
      owner.apiRequests
        .getReportedFailures(fingerprint)
        .get("POST /documents/{documentId}/sync"),
    ).toBeUndefined();
  } finally {
    globalThis.fetch = originalFetch;
    owner.dispose();
    ownerDb.close();
  }
}, 30_000);
