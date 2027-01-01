import { describe, expect, test } from "bun:test";
import { hasValidMethodPayload } from "./coLocatedRustEngineValidators";

function accepts(method: string, fields: Record<string, unknown>): boolean {
  return hasValidMethodPayload({ id: 1, method, ...fields }, method);
}

const ids = (count: number) =>
  Array.from({ length: count }, (_, index) => `id-${index}`);

function restored(content: Record<string, unknown>) {
  return { params: { content: { text: "", ...content }, localId: "doc-1" } };
}

const SEED = {
  blobKeyBase64: "key",
  blobNamespace: "blobs",
  epoch1UserEncryptionSecretKeyBase64: "secret",
  identityTrustDomain: "domain",
  organizationId: "org-1",
  referenceDate: "2026-01-01",
  rootId: "root-1",
  signingPrivateKeyBase64: "private",
  writerUserId: "user-1",
};

/** What a command takes the most of, and a message with that many. */
const LIMITS: ReadonlyArray<
  [method: string, max: number, fields: (n: number) => Record<string, unknown>]
> = [
  [
    "listItemWindow",
    2 ** 32 - 1,
    (limit) => ({
      input: {
        containerId: null,
        limit,
        offset: 0,
        sort: { direction: "asc", key: "name" },
      },
    }),
  ],
  ["listAllDocuments", 10_000, (n) => ({ options: { shards: ids(n) } })],
  [
    "listRecoveryFolders",
    1_000,
    (n) => ({ accessibleOrganizationIds: ids(n) }),
  ],
  [
    "relinkDocument",
    1_000,
    (n) => ({ params: { addContainerIds: ids(n), localId: "doc-1" } }),
  ],
  [
    "restoreDocumentContent",
    10_000,
    (n) => restored({ rows: ids(n).map((id) => ({ fields: {}, id })) }),
  ],
  [
    "restoreDocumentContent",
    512,
    (n) =>
      restored({
        attachments: ids(n).map((slotId) => ({
          byteLength: 1,
          contentSha256: "hash",
          name: "a.pdf",
          slotId,
        })),
      }),
  ],
  [
    "seedVerifyLocal",
    256,
    (n) => ({
      params: {
        ...SEED,
        assets: Object.fromEntries(ids(n).map((id) => [`${id}.json`, "e30="])),
      },
    }),
  ],
  [
    "appendBackupRestoreChunk",
    4 * 1024 * 1024,
    (n) => ({ bytes: new Uint8Array(n), chunkIndex: 0, sessionId: "backup-1" }),
  ],
  [
    "openIdentity",
    8 * 1024,
    (n) => ({
      keyPairs: {
        encapsulationPublicKey: new Uint8Array(1),
        encapsulationSecretKey: new Uint8Array(1),
        signingPublicKey: new Uint8Array(1),
        signingSecretKey: new Uint8Array(n),
      },
    }),
  ],
];

describe("the limits of worker messages", () => {
  test.each(LIMITS)("%s: %d at most", (method, max, fields) => {
    expect(accepts(method, fields(max))).toBe(true);
    expect(accepts(method, fields(max + 1))).toBe(false);
  });

  test("the first fields of a document are texts, and the seed is the worker's own", () => {
    const open = (params: Record<string, unknown>) =>
      accepts("openDocumentSession", {
        params: { localId: "doc-1", ...params },
      });
    expect(open({ initialFields: { body: "", title: "Plan" } })).toBe(true);
    expect(open({ initialFields: { body: "", title: 7 } })).toBe(false);
    expect(open({ runtimePeerSeed: "seed" })).toBe(false);
  });
});
