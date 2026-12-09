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
});
