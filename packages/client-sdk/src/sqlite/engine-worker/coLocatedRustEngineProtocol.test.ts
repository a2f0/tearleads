import { describe, expect, test } from "bun:test";
import {
  extractMalformedRequestId,
  isCoLocatedRustEngineRequest,
} from "./coLocatedRustEngineProtocol";
import type { CoLocatedEngineOpenOptions } from "./protocol";

const TEST_OPEN_OPTIONS: CoLocatedEngineOpenOptions = {
  cipher: "chacha20",
  dbName: "rust-engine-protocol-test",
  key: "a".repeat(64),
  persistence: "memory",
  scopeKey: "scope-rust-protocol",
};

describe("coLocatedRustEngineProtocol request validation", () => {
  test("accepts valid payloads for every method and rejects malformed or silent-plaintext requests", () => {
    const validSamples: unknown[] = [
      { id: 1, method: "open", options: TEST_OPEN_OPTIONS },
      { id: 2, method: "version" },
      { id: 3, method: "migrateSchema" },
      {
        id: 4,
        method: "upsertContainer",
        params: { id: "c1", organizationId: "org-1" },
      },
      { id: 5, method: "listContainers", organizationId: "org-1" },
      { id: 6, method: "saveDocument", params: { localId: "d1" } },
      { id: 7, method: "readDocument", localId: "d1" },
      { id: 8, method: "listDocuments", containerId: "c1" },
      { id: 9, limit: 25, method: "searchDocuments", query: "hello" },
      {
        endDate: "2026-07-31",
        id: 10,
        method: "queryCalendar",
        startDate: "2026-07-01",
      },
      {
        bytes: new Uint8Array([1, 2]),
        id: 11,
        method: "writeBlob",
        storageKey: "k",
      },
      { id: 111, method: "readBlob", storageKey: "k" },
      {
        id: 12,
        method: "exportBackup",
        options: { includeBlobs: true, password: "strong-password" },
      },
      {
        id: 13,
        method: "exportBackup",
        options: { allowUnencrypted: true, includeBlobs: false },
      },
      {
        archiveBytes: new Uint8Array([3]),
        id: 14,
        method: "inspectBackup",
        password: "pw",
      },
      {
        archiveBytes: new Uint8Array([3]),
        id: 15,
        method: "restoreBackup",
        options: { password: "pw" },
      },
      { id: 16, method: "close" },
      { id: 17, method: "delete" },
      {
        config: {
          apiOrigin: "https://api.example.test",
          deviceId: "dev-1",
          userId: "u1",
        },
        id: 18,
        initialCrawl: true,
        method: "syncStart",
        session: {
          issuedAtMs: 1_750_000_000_000,
          token: "tok",
          userId: "u1",
        },
      },
      {
        id: 185,
        method: "syncSetSession",
        session: {
          issuedAtMs: 1_750_000_000_000,
          token: "tok-refreshed",
          userId: "u1",
        },
      },
      { id: 19, method: "syncNow" },
      { id: 20, method: "syncNow", parentId: "p1" },
      { containerId: "c1", id: 205, method: "syncNow" },
      { id: 21, method: "syncStatus" },
      { id: 22, method: "syncLogout" },
      { id: 225, method: "syncSetOnline", online: false },
      { id: 23, method: "deleteBlob", storageKey: "blob-1" },
    ];
    for (const sample of validSamples) {
      expect(isCoLocatedRustEngineRequest(sample)).toBe(true);
    }

    const invalidSamples: unknown[] = [
      { id: 1, method: "open" },
      {
        id: 1,
        method: "open",
        options: { ...TEST_OPEN_OPTIONS, persistence: "bogus" },
      },
      {
        id: 1,
        method: "open",
        options: { ...TEST_OPEN_OPTIONS, persistence: undefined },
      },
      {
        id: 1,
        method: "open",
        options: { ...TEST_OPEN_OPTIONS, cipher: "plaintext" },
      },
      {
        id: 4,
        method: "upsertContainer",
        params: { id: "c1", organizationId: "org-1", parentId: 42 },
      },
      {
        id: 4,
        method: "upsertContainer",
        params: { id: "c1", organizationId: "org-1", rootLaneMember: "yes" },
      },
      {
        id: 6,
        method: "saveDocument",
        params: { containerId: 5, localId: "d1" },
      },
      {
        id: 6,
        method: "saveDocument",
        params: { documentKind: 123, localId: "d1" },
      },
      {
        id: 6,
        method: "saveDocument",
        params: { icon: true, localId: "d1" },
      },
      { id: 2, method: "readDocument" },
      { id: 3, method: "writeBlob", storageKey: "k" },
      { id: 3, method: "deleteBlob" },
      { id: 3, method: "deleteBlob", storageKey: "" },
      { id: 3, method: "deleteBlob", storageKey: 42 },
      { id: 4, limit: "25", method: "searchDocuments", query: "hello" },
      { id: 4, limit: -1, method: "searchDocuments", query: "hello" },
      { id: 4, limit: 1.5, method: "searchDocuments", query: "hello" },
      { id: 4, limit: Number.NaN, method: "searchDocuments", query: "hello" },
      {
        archiveBytes: new Uint8Array([1]),
        id: 5,
        method: "inspectBackup",
        password: 123,
      },
      { id: 6, method: "exportBackup" },
      { id: 6, method: "exportBackup", options: {} },
      { id: 6, method: "exportBackup", options: { password: "" } },
      { id: 6, method: "exportBackup", options: { password: 123 } },
      {
        id: 6,
        method: "exportBackup",
        options: { allowUnencrypted: true, password: "pw" },
      },
      {
        id: 6,
        method: "exportBackup",
        options: { allowUnencrypted: true, password: "" },
      },
      {
        id: 6,
        method: "exportBackup",
        options: { kdfIterations: 0, password: "pw" },
      },
      { id: 7, method: "listContainers", organizationId: "" },
      { id: 7, method: "listContainers", organizationId: 42 },
      { id: 8, method: "restoreBackup", options: [] },
      {
        id: 9,
        method: "saveDocument",
        params: { fields: "bad", localId: "d1" },
      },
      {
        id: 9,
        method: "saveDocument",
        params: { localId: "d1", rows: [{ fields: {}, id: "" }] },
      },
      {
        id: 9,
        method: "saveDocument",
        params: { localId: "d1", runtimePeerSeed: "smuggled-seed" },
      },
      {
        id: 9,
        method: "saveDocument",
        params: {
          attachments: [
            {
              byteLength: 10,
              contentSha256: "a",
              name: "n",
              slotId: "s",
              storageKey: 123,
            },
          ],
          localId: "d1",
        },
      },
      {
        id: 9,
        method: "saveDocument",
        params: { fields: { count: 42 }, localId: "d1" },
      },
      {
        id: 9,
        method: "saveDocument",
        params: {
          localId: "d1",
          rows: [{ fields: { bad: true }, id: "r1" }],
        },
      },
      {
        config: { apiOrigin: "", deviceId: "dev-1", userId: "u1" },
        id: 18,
        method: "syncStart",
        session: { issuedAtMs: 1, token: "tok", userId: "u1" },
      },
      {
        config: {
          apiOrigin: "https://api.example.test",
          deviceId: "dev-1",
          userId: "u1",
        },
        id: 18,
        method: "syncStart",
        session: { issuedAtMs: 1, token: 123, userId: "u1" },
      },
      {
        config: {
          apiOrigin: "https://api.example.test",
          deviceId: "dev-1",
          userId: "u1",
        },
        id: 18,
        method: "syncStart",
        session: { issuedAtMs: 1, token: "tok", userId: "u2" },
      },
      { containerId: "", id: 19, method: "syncNow" },
      { containerId: "c1", id: 19, method: "syncNow", parentId: "p1" },
      { id: 19, method: "syncNow", parentId: 123 },
      { id: 19, method: "syncSetSession", session: { userId: "u1" } },
      {
        id: 9,
        method: "saveDocument",
        params: {
          attachments: [
            { byteLength: -1, contentSha256: "a", name: "n", slotId: "s" },
          ],
          localId: "d1",
        },
      },
    ];
    for (const sample of invalidSamples) {
      expect(isCoLocatedRustEngineRequest(sample)).toBe(false);
    }

    expect(extractMalformedRequestId({ id: 42, method: "exportBackup" })).toBe(
      42,
    );
    expect(
      extractMalformedRequestId({ id: 42, method: "unrelatedMessage" }),
    ).toBeNull();
    expect(extractMalformedRequestId("not-an-object")).toBeNull();
  });

  test("validates every extra domain and ViewModel slice method at the worker trust boundary", () => {
    const validExtra: unknown[] = [
      { containerId: "c1", id: 101, method: "getContainer" },
      { id: 102, method: "listChildContainers", parentId: "p1" },
      { force: true, id: 103, ids: ["c1", "c2"], method: "deleteContainers" },
      { id: 104, limit: 20, method: "searchContainers", query: "docs" },
      {
        containerId: "c1",
        id: 105,
        method: "recordContainerTombstone",
        reason: "deleted",
        updatedAt: "2026-08-01T00:00:00Z",
      },
      {
        force: false,
        id: 106,
        localId: "d1",
        method: "deleteDocument",
        onlyIf: "never-sent",
        purgeBlobs: true,
      },
      {
        containerIds: ["c1"],
        id: 107,
        localId: "d1",
        method: "setDocumentContainerLinks",
      },
      { id: 108, localId: "d1", method: "listDocumentContainerLinks" },
      {
        id: 109,
        includePayloads: true,
        limit: 50,
        localId: "d1",
        method: "listDocumentHistory",
      },
      { containerId: "c1", id: 110, limit: 10, method: "listContacts" },
      {
        id: 111,
        method: "getOrgReadModel",
        organizationId: "org-1",
        requesterUserId: "u1",
      },
      { id: 112, method: "listOrgSyncPauses" },
      {
        id: 113,
        method: "setOrgSyncPause",
        organizationId: "org-1",
        paused: true,
        resumeNonce: "n1",
      },
      {
        id: 114,
        lane: "document",
        limit: 25,
        method: "listLocalIntents",
        status: "queued",
      },
      { id: 115, method: "listLocalSyncNotices" },
      { id: 116, limit: 15, method: "listSecurityIncidents" },
      {
        id: 117,
        identityTrustDomain: "example.test",
        method: "getDeviceEnrollment",
        userId: "u1",
      },
      { id: 118, method: "listSliceRevisions" },
      {
        id: 119,
        method: "getSliceSnapshot",
        params: { containerId: "c1" },
        slice: "explorer",
      },
      {
        config: {
          apiOrigin: "https://api.example.test",
          deviceId: "dev-1",
          userId: "u1",
        },
        id: 120,
        initialCrawl: false,
        method: "syncStart",
      },
      {
        config: {
          apiOrigin: "https://api.example.test",
          deviceId: "dev-1",
          userId: "u1",
        },
        id: 121,
        method: "syncStart",
        session: {
          issuedAtMs: 1_700_000_000_000,
          token: "tok-1",
          userId: "u1",
        },
      },
    ];
    for (const sample of validExtra) {
      expect(isCoLocatedRustEngineRequest(sample)).toBe(true);
    }

    const invalidExtra: ReadonlyArray<{
      readonly id: number;
      readonly method: string;
      [k: string]: unknown;
    }> = [
      {
        config: {
          apiOrigin: "https://api.example.test",
          deviceId: "dev-1",
          userId: "u1",
        },
        id: 200,
        method: "syncStart",
        session: { token: "", userId: "u1" },
      },
      {
        config: {
          apiOrigin: "https://api.example.test",
          deviceId: "dev-1",
          userId: "u1",
        },
        id: 221,
        method: "syncStart",
        session: "not-an-object",
      },
      { containerId: "", id: 201, method: "getContainer" },
      { id: 202, method: "listChildContainers" },
      { id: 203, ids: [""], method: "deleteContainers" },
      { id: 204, limit: 0, method: "searchContainers", query: "q" },
      {
        containerId: "c1",
        id: 205,
        method: "recordContainerTombstone",
        reason: "bogus",
      },
      { force: "yes", id: 206, localId: "d1", method: "deleteDocument" },
      { id: 206, localId: "d1", method: "deleteDocument", onlyIf: "bogus" },
      {
        containerIds: [123],
        id: 207,
        localId: "d1",
        method: "setDocumentContainerLinks",
      },
      { id: 208, method: "listDocumentContainerLinks" },
      { id: 209, limit: -5, localId: "d1", method: "listDocumentHistory" },
      { id: 210, limit: 1.5, method: "listContacts" },
      { id: 211, method: "getOrgReadModel", organizationId: "" },
      {
        id: 213,
        method: "setOrgSyncPause",
        organizationId: "org-1",
        paused: "true",
      },
      { id: 214, lane: "", method: "listLocalIntents" },
      { id: 216, limit: 0, method: "listSecurityIncidents" },
      {
        id: 217,
        identityTrustDomain: "example.test",
        method: "getDeviceEnrollment",
      },
      { id: 219, method: "getSliceSnapshot", slice: "unknown-slice" },
      {
        id: 220,
        method: "getSliceSnapshot",
        params: ["not-object"],
        slice: "runtime",
      },
    ];
    for (const sample of invalidExtra) {
      expect(isCoLocatedRustEngineRequest(sample)).toBe(false);
      expect(extractMalformedRequestId(sample)).toBe(sample.id);
    }
    // Object.prototype keys must never pass validation or throw.
    for (const protoMethod of [
      "constructor",
      "toString",
      "valueOf",
      "hasOwnProperty",
      "__proto__",
    ]) {
      const sample = { id: 300, method: protoMethod };
      expect(isCoLocatedRustEngineRequest(sample)).toBe(false);
      expect(extractMalformedRequestId(sample)).toBeNull();
    }

    const seedBase = {
      assets: { "manifest.json": "e30=" },
      rootId: "r",
      signingPrivateKeyBase64: "c2s=",
      writerUserId: "u",
    };
    expect(
      isCoLocatedRustEngineRequest({
        id: 301,
        method: "seedLocalContinuity",
        params: {
          ...seedBase,
          identityTrustDomain: "https://api.example.test",
          organizationId: "o",
        },
      }),
    ).toBe(true);
    expect(
      isCoLocatedRustEngineRequest({
        id: 302,
        method: "seedVerifyLocal",
        params: { ...seedBase, identityTrustDomain: null },
      }),
    ).toBe(true);
    expect(
      isCoLocatedRustEngineRequest({
        id: 303,
        method: "seedLocalContinuity",
        params: { ...seedBase, identityTrustDomain: 42, organizationId: "o" },
      }),
    ).toBe(false);
  });
});
