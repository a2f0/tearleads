import { describe, expect, test } from "bun:test";
import {
  extractMalformedRequestId,
  isCoLocatedRustEngineRequest,
} from "./coLocatedRustEngineProtocol";
import { dirtySlicesForRustCommand } from "./coLocatedRustPushHub";

const CLAIM_TOKEN = "claim-nonce-query-proto-0123456789abcdef";

describe("Engine query, sync, auth, and org worker protocol validators", () => {
  test("a question for waiting changes names a lane and a status, or neither", () => {
    const base = { id: 1, method: "listLocalIntents" };
    for (const sample of [
      base,
      { ...base, limit: 1_000 },
      { ...base, lane: "container.move", status: "blocked" },
    ]) {
      expect(isCoLocatedRustEngineRequest(sample)).toBe(true);
    }
    for (const sample of [
      { ...base, lane: "container.move" },
      { ...base, status: "pending" },
      { ...base, lane: "container-move", status: "pending" },
      { ...base, lane: "container.move", status: "waiting" },
    ]) {
      expect(isCoLocatedRustEngineRequest(sample)).toBe(false);
    }
  });

  test("accepts valid query, sync, and new auth/org workflow requests", () => {
    const valid: ReadonlyArray<Record<string, unknown>> = [
      {
        containerId: "root-1",
        id: 1,
        method: "bootstrapLocalRootContainer",
        organizationId: "org-1",
      },
      {
        id: 2,
        identityTrustDomain: "https://api.example",
        method: "getBoundUserId",
        signingKeyFingerprint: "a".repeat(64),
      },
      {
        id: 3,
        input: {
          encapsulationPublicKeyBase64: "AAAA",
          identityTrustDomain: "https://api.example",
          provenance: "self",
          signingPublicKeyBase64: "BBBB",
          userId: "u-1",
        },
        method: "setIdentityAccountBinding",
      },
      { id: 4, method: "getDatabaseCharacteristics" },
      {
        id: 41,
        input: {
          identityTrustDomain: "https://api.example",
          organizationId: null,
          ownerUserId: null,
        },
        method: "getOrganizationRoot",
      },
      { id: 5, method: "listLocalOrganizations", requesterUserId: "u-1" },
      {
        id: 6,
        method: "listAllDocuments",
        options: {
          documentKind: "note",
          limit: 25,
          offset: 0,
          sort: "title_asc",
        },
      },
      {
        id: 7,
        localId: "doc-1",
        method: "loadDocumentSummary",
        requireHydrated: true,
      },
      {
        id: 8,
        method: "searchDocumentsDetailed",
        options: {
          allowEmptyQuery: true,
          documentKinds: ["note"],
          itemKinds: ["document", "container"],
          limit: 20,
          offset: 0,
          query: "alpha",
          scope: { kind: "global", trashContainerIds: ["ctr-trash"] },
        },
      },
      {
        id: 9,
        method: "queryCalendarDetailed",
        options: {
          categories: ["event"],
          endDate: "2026-05-31",
          organizationId: "org-1",
          startDate: "2026-05-01",
        },
      },
      {
        id: 10,
        method: "listCalendarSources",
        options: { organizationId: "org-1" },
      },
      { id: 11, limit: 100, method: "listPendingWrites" },
      { id: 110, method: "listPendingWrites", withLeavers: true },
      { id: 12, method: "dismissLocalSyncNotice", noticeId: "notice-1" },
      {
        id: 120,
        input: {
          appKind: "documents",
          heldPath: "ctr-plans/ctr-shared//",
          localId: "doc-1",
        },
        method: "confirmHeldPlace",
      },
      { id: 13, method: "getBlobThumbnail", storageKey: "blob-1" },
      {
        id: 14,
        method: "recordBlobThumbnail",
        mimeType: "image/webp",
        rendererVersion: 1,
        status: "ready",
        storageKey: "blob-1",
      },
      {
        id: 15,
        method: "recordBlobThumbnail",
        mimeType: null,
        rendererVersion: 1,
        status: "unrenderable",
        storageKey: "blob-2",
      },
      {
        id: 151,
        method: "recordBlobThumbnail",
        mimeType: null,
        rendererVersion: 1,
        status: "retryable",
        storageKey: "blob-3",
      },
      { id: 16, method: "deleteBlobThumbnail", storageKey: "blob-1" },
      { id: 161, method: "clearBlobThumbnails" },
      {
        after: "blob-1",
        id: 17,
        limit: 10,
        method: "listBlobsNeedingThumbnails",
        rendererVersion: 1,
      },
      {
        id: 18,
        method: "listContactIdentityCandidates",
        options: { limit: 5, userId: "u-1" },
      },
      {
        documentId: "srv-doc-1",
        id: 19,
        localId: "doc-1",
        method: "syncRequestDocumentSync",
      },
      {
        documentId: "srv-doc-1",
        id: 20,
        localId: "doc-1",
        method: "syncRequestAttachmentSync",
      },
      {
        frontier: {
          contentKeyEpoch: 1,
          documentId: "srv-doc-1",
          expectedLinkSetManifestHash: "a".repeat(64),
          expectedTargetHash: "b".repeat(64),
        },
        id: 21,
        method: "syncPullDocumentPage",
      },
      {
        checkpointManifestHash: "c".repeat(64),
        documentId: "srv-doc-1",
        id: 22,
        method: "syncFetchPurgeProof",
      },
      {
        containerIds: ["ctr-1", "ctr-2"],
        id: 23,
        includeMetadataDocument: true,
        method: "syncQueryContainerProjections",
      },
      {
        documentId: "srv-doc-1",
        id: 24,
        method: "syncListDocumentAttachments",
      },
      {
        id: 25,
        input: {
          claimToken: CLAIM_TOKEN,
          operation: "login",
          useEnrolledDeviceKey: true,
          userId: "u-1",
        },
        method: "remoteAuthWorkflow",
      },
      {
        id: 26,
        input: { operation: "logout" },
        method: "remoteAuthWorkflow",
      },
      {
        id: 27,
        input: { claimToken: CLAIM_TOKEN, operation: "startDevicePairing" },
        method: "remoteAuthWorkflow",
      },
      {
        id: 28,
        input: {
          claimToken: CLAIM_TOKEN,
          operation: "finishDevicePairing",
          pairingId: "p-1",
        },
        method: "remoteAuthWorkflow",
      },
      {
        id: 29,
        input: {
          claimToken: CLAIM_TOKEN,
          operation: "recoverWithSeedPhrase",
          seedPhrase: `${"abandon ".repeat(23)}art`,
        },
        method: "remoteAuthWorkflow",
      },
      {
        id: 30,
        input: { operation: "listUserOrganizations" },
        method: "remoteOrgWorkflow",
      },
      {
        id: 31,
        input: {
          operation: "importVerifiedUser",
          provenance: "link",
          userId: "u-2",
        },
        method: "remoteOrgWorkflow",
      },
      { documentId: "srv-doc-1", id: 32, method: "findDocumentSummary" },
      {
        documentId: "srv-doc-1",
        id: 33,
        method: "findDocumentSummary",
        options: { containerId: "ctr-1", requireHydrated: true },
      },
      { id: 34, method: "digestDocuments" },
      {
        id: 35,
        method: "digestDocuments",
        options: { containerId: "ctr-1", documentKind: "note" },
      },
      { id: 36, method: "digestDocumentFolders" },
      { id: 37, method: "listAllDocuments", options: { shards: ["0a", "ff"] } },
      {
        documentId: "srv-doc-1",
        id: 38,
        method: "listDocumentFinalVoidUpdateIds",
      },
      { id: 39, method: "syncWantGroupNames", organizationId: "org-1" },
    ];
    for (const sample of valid) {
      expect(isCoLocatedRustEngineRequest(sample)).toBe(true);
    }
  });

  test("rejects malformed payloads and missing claimToken on secret auth ops", () => {
    const invalid: ReadonlyArray<Record<string, unknown> & { id: number }> = [
      { id: 101, method: "getBoundUserId", signingKeyFingerprint: "abc" },
      {
        id: 102,
        input: { userId: "u-1" },
        method: "setIdentityAccountBinding",
      },
      { id: 103, method: "dismissLocalSyncNotice", noticeId: "" },
      { id: 104, method: "listPendingWrites", withLeavers: "yes" },
      { id: 123, method: "syncWantGroupNames", organizationId: "" },
      {
        id: 121,
        input: {
          appKind: "other",
          heldPath: "ctr-plans/ctr-shared//",
          localId: "doc-1",
        },
        method: "confirmHeldPlace",
      },
      {
        id: 122,
        input: {
          appKind: "documents",
          heldPath: "",
          localId: "doc-1",
        },
        method: "confirmHeldPlace",
      },
      {
        id: 117,
        input: {
          identityTrustDomain: "https://api.example",
          organizationId: "",
          ownerUserId: "u-1",
        },
        method: "getOrganizationRoot",
      },
      {
        id: 104,
        method: "recordBlobThumbnail",
        mimeType: null,
        status: "ready",
        storageKey: "blob-1",
      },
      {
        id: 105,
        method: "recordBlobThumbnail",
        mimeType: "image/png",
        status: "unrenderable",
        storageKey: "blob-1",
      },
      {
        containerIds: [],
        id: 106,
        method: "syncQueryContainerProjections",
      },
      {
        frontier: { contentKeyEpoch: -1, documentId: "d1" },
        id: 107,
        method: "syncPullDocumentPage",
      },
      // Secret auth ops MUST fail validation without claimToken.
      { id: 108, input: { operation: "login" }, method: "remoteAuthWorkflow" },
      {
        id: 109,
        input: { operation: "startDevicePairing" },
        method: "remoteAuthWorkflow",
      },
      {
        id: 110,
        input: { operation: "finishDevicePairing", pairingId: "p-1" },
        method: "remoteAuthWorkflow",
      },
      {
        id: 111,
        input: { operation: "recoverWithSeedPhrase", seedPhrase: "x" },
        method: "remoteAuthWorkflow",
      },
      { documentId: "", id: 112, method: "findDocumentSummary" },
      {
        documentId: "srv-doc-1",
        id: 113,
        method: "findDocumentSummary",
        options: { requireHydrated: "yes" },
      },
      {
        documentId: "srv-doc-1",
        id: 114,
        method: "findDocumentSummary",
        options: { containerId: 7 },
      },
      { id: 115, method: "digestDocuments", options: { documentKind: 7 } },
      { id: 116, method: "listAllDocuments", options: { shards: "0a" } },
      {
        documentId: "",
        id: 117,
        method: "listDocumentFinalVoidUpdateIds",
      },
    ];
    for (const sample of invalid) {
      expect(isCoLocatedRustEngineRequest(sample)).toBe(false);
      expect(extractMalformedRequestId(sample)).toBe(sample.id);
    }
  });

  test("dirtySlicesForRustCommand respects created and dismissed result hints", () => {
    expect(
      dirtySlicesForRustCommand(
        { method: "bootstrapLocalRootContainer" },
        {
          kind: "localRootBootstrapped",
          result: { containerId: "root-1", created: true },
        },
      ),
    ).toContain("explorer");
    expect(
      dirtySlicesForRustCommand(
        { method: "bootstrapLocalRootContainer" },
        {
          kind: "localRootBootstrapped",
          result: { containerId: "root-1", created: false },
        },
      ),
    ).toEqual([]);
    expect(
      dirtySlicesForRustCommand(
        { method: "dismissLocalSyncNotice", noticeId: "n-1" },
        {
          kind: "localSyncNoticeDismissed",
          result: { dismissed: true, id: "n-1" },
        },
      ),
    ).toContain("sync-queues");
    expect(
      dirtySlicesForRustCommand(
        { method: "dismissLocalSyncNotice", noticeId: "n-1" },
        {
          kind: "localSyncNoticeDismissed",
          result: { dismissed: false, id: "n-1" },
        },
      ),
    ).toEqual([]);
    expect(
      dirtySlicesForRustCommand(
        {
          input: {
            appKind: "documents",
            heldPath: "ctr-plans/ctr-shared//",
            localId: "doc-1",
          },
          method: "confirmHeldPlace",
        },
        {
          kind: "heldPlaceConfirmed",
          result: { confirmed: true },
        },
      ),
    ).toEqual([
      "explorer",
      "document-session",
      "sync-queues",
      "system-monitor",
    ]);
    expect(
      dirtySlicesForRustCommand(
        {
          input: {
            appKind: "documents",
            heldPath: "ctr-plans/ctr-shared//",
            localId: "doc-1",
          },
          method: "confirmHeldPlace",
        },
        {
          kind: "heldPlaceConfirmed",
          result: { confirmed: false },
        },
      ),
    ).toEqual([]);
    expect(
      dirtySlicesForRustCommand({
        documentId: "srv-1",
        localId: "doc-1",
        method: "syncRequestDocumentSync",
      }),
    ).toContain("sync-queues");
  });
});
