import { describe, expect, test } from "bun:test";
import {
  operationRequestPath,
  operationRequestPathWithQuery,
} from "./definition";
import {
  getTransparencyCheckpointOperation,
  getTransparencyConsistencyProofOperation,
  getTransparencyInclusionProofOperation,
  getTransparencyTileOperation,
  isGetTransparencyCheckpointOperationResponse,
  isGetTransparencyConsistencyProofOperationResponse,
  isGetTransparencyInclusionProofOperationResponse,
  isGetTransparencyTileOperationResponse,
  isListTransparencyEntriesOperationResponse,
  listTransparencyEntriesOperation,
  TransparencyConsistencyProofQuerySchema,
  TransparencyInclusionProofQuerySchema,
  TransparencyLogPathParamsSchema,
  TransparencyMonitorEntriesQuerySchema,
  TransparencyTilePathParamsSchema,
  TransparencyTileQuerySchema,
} from "./transparency";

const LOG_ID = "transparency.tearleads.com/v1/prod";
const HASH_A = "a".repeat(64);
const HASH_B = "b".repeat(64);
const ISSUED_AT = "2026-12-29T00:00:00.000Z";

function makeCheckpoint(treeSize: number) {
  return {
    c2spNoteSignature: "c2sp-sig",
    issuedAt: ISSUED_AT,
    logId: LOG_ID,
    logKeyFingerprint: HASH_A,
    logRoot: HASH_B,
    mapRoot: null,
    signature: "ml-dsa-sig",
    treeSize,
    version: 1 as const,
    witnessCosignatures: [
      {
        algorithm: "ed25519-cosignature-v1" as const,
        signature: "witness-sig",
        timestampUnixSeconds: 1_798_502_400,
        witnessId: "witness.example/prod",
      },
    ],
  };
}

describe("transparency operation contracts", () => {
  test("encodes logId path segments and rejects invalid C2SP origins", () => {
    expect(
      operationRequestPath(getTransparencyCheckpointOperation, {
        logId: LOG_ID,
      }),
    ).toBe(
      "/transparency/logs/transparency.tearleads.com%2Fv1%2Fprod/checkpoint",
    );
    expect(
      operationRequestPathWithQuery(
        getTransparencyTileOperation,
        { logId: LOG_ID, tileIndex: 0, tileLevel: 0 },
        { width: 12 },
      ),
    ).toBe(
      "/transparency/logs/transparency.tearleads.com%2Fv1%2Fprod/tiles/0/0?width=12",
    );
    expect(
      operationRequestPathWithQuery(
        getTransparencyInclusionProofOperation,
        { logId: LOG_ID },
        { leafHash: HASH_A, treeSize: 5 },
      ),
    ).toBe(
      `/transparency/logs/transparency.tearleads.com%2Fv1%2Fprod/proofs/inclusion?leafHash=${HASH_A}&treeSize=5`,
    );
    expect(
      operationRequestPathWithQuery(
        getTransparencyConsistencyProofOperation,
        { logId: LOG_ID },
        { first: 2, second: 5 },
      ),
    ).toBe(
      "/transparency/logs/transparency.tearleads.com%2Fv1%2Fprod/proofs/consistency?first=2&second=5",
    );
    expect(
      operationRequestPathWithQuery(
        listTransparencyEntriesOperation,
        { logId: LOG_ID },
        { limit: 32, start: 0 },
      ),
    ).toBe(
      "/transparency/logs/transparency.tearleads.com%2Fv1%2Fprod/entries?limit=32&start=0",
    );

    for (const invalid of [
      "",
      "https://transparency.tearleads.com/v1/prod",
      "/leading/slash",
      "trailing/slash/",
      "double//slash",
      "dot/./segment",
      "parent/../segment",
      "has space",
      "has+plus",
    ]) {
      expect(
        TransparencyLogPathParamsSchema.safeParse({ logId: invalid }).success,
      ).toBe(false);
    }
  });

  test("validates tile, inclusion, consistency, and entries parameter bounds", () => {
    expect(
      TransparencyTilePathParamsSchema.safeParse({
        logId: LOG_ID,
        tileIndex: "0",
        tileLevel: "7",
      }).success,
    ).toBe(true);
    expect(
      TransparencyTilePathParamsSchema.safeParse({
        logId: LOG_ID,
        tileIndex: "01",
        tileLevel: "0",
      }).success,
    ).toBe(false);
    expect(
      TransparencyTilePathParamsSchema.safeParse({
        logId: LOG_ID,
        tileIndex: 0,
        tileLevel: 8,
      }).success,
    ).toBe(false);
    expect(TransparencyTileQuerySchema.safeParse({ width: 0 }).success).toBe(
      false,
    );
    expect(TransparencyTileQuerySchema.safeParse({ width: 257 }).success).toBe(
      false,
    );

    expect(
      TransparencyInclusionProofQuerySchema.safeParse({
        leafIndex: 0,
        treeSize: 1,
      }).success,
    ).toBe(true);
    expect(
      TransparencyInclusionProofQuerySchema.safeParse({
        leafHash: HASH_A,
        treeSize: 1,
      }).success,
    ).toBe(true);
    expect(
      TransparencyInclusionProofQuerySchema.safeParse({
        treeSize: 1,
      }).success,
    ).toBe(false);
    expect(
      TransparencyInclusionProofQuerySchema.safeParse({
        leafHash: HASH_A,
        leafIndex: 0,
        treeSize: 1,
      }).success,
    ).toBe(false);
    expect(
      TransparencyInclusionProofQuerySchema.safeParse({
        leafIndex: 3,
        treeSize: 3,
      }).success,
    ).toBe(false);

    expect(
      TransparencyConsistencyProofQuerySchema.safeParse({
        first: 4,
        second: 3,
      }).success,
    ).toBe(false);
    expect(
      TransparencyMonitorEntriesQuerySchema.safeParse({
        limit: 257,
      }).success,
    ).toBe(false);
  });

  test("enforces response invariants across checkpoint, tile, proofs, and entries", () => {
    const validCheckpointResponse = {
      c2spLogVkey: `${LOG_ID}+deadbeef+AAAA`,
      genesisLogRoot: HASH_B,
      genesisTreeSize: 0,
      logId: LOG_ID,
      logKeyFingerprint: HASH_A,
      sequencedTreeSize: 5,
      signedCheckpoint: makeCheckpoint(5),
      signedTreeSize: 5,
      sourceCheckpoint: null,
      status: "active" as const,
      witnessedAt: ISSUED_AT,
      witnessedCheckpoint: makeCheckpoint(4),
      witnessedTreeSize: 4,
    };
    expect(
      isGetTransparencyCheckpointOperationResponse(validCheckpointResponse),
    ).toBe(true);
    expect(
      isGetTransparencyCheckpointOperationResponse({
        ...validCheckpointResponse,
        signedTreeSize: 6,
      }),
    ).toBe(false);
    expect(
      isGetTransparencyCheckpointOperationResponse({
        ...validCheckpointResponse,
        witnessedAt: null,
      }),
    ).toBe(false);
    expect(
      isGetTransparencyCheckpointOperationResponse({
        ...validCheckpointResponse,
        status: "draft",
      }),
    ).toBe(false);
    expect(
      isGetTransparencyCheckpointOperationResponse({
        ...validCheckpointResponse,
        status: "aborted",
      }),
    ).toBe(false);

    expect(
      isGetTransparencyTileOperationResponse({
        hashesHex: `${HASH_A}${HASH_B}`,
        logId: LOG_ID,
        tileIndex: 0,
        tileLevel: 0,
        tileWidth: 2,
      }),
    ).toBe(true);
    expect(
      isGetTransparencyTileOperationResponse({
        hashesHex: HASH_A,
        logId: LOG_ID,
        tileIndex: 0,
        tileLevel: 0,
        tileWidth: 2,
      }),
    ).toBe(false);

    expect(
      isGetTransparencyInclusionProofOperationResponse({
        auditPath: [HASH_B],
        leafHash: HASH_A,
        leafIndex: 0,
        logId: LOG_ID,
        treeSize: 2,
      }),
    ).toBe(true);
    expect(
      isGetTransparencyInclusionProofOperationResponse({
        auditPath: [],
        leafHash: HASH_A,
        leafIndex: 2,
        logId: LOG_ID,
        treeSize: 2,
      }),
    ).toBe(false);

    expect(
      isGetTransparencyConsistencyProofOperationResponse({
        firstTreeSize: 2,
        logId: LOG_ID,
        nodeHashes: [HASH_A],
        secondTreeSize: 5,
      }),
    ).toBe(true);
    expect(
      isGetTransparencyConsistencyProofOperationResponse({
        firstTreeSize: 6,
        logId: LOG_ID,
        nodeHashes: [],
        secondTreeSize: 5,
      }),
    ).toBe(false);

    expect(
      isListTransparencyEntriesOperationResponse({
        entries: [
          {
            canonicalLeafJson: '{"version":1}',
            isTerminal: true,
            leafHash: HASH_A,
            leafIndex: 0,
            leafKind: "root_identity_pop",
            lineageHash: HASH_B,
            objectKey: "user:00000000-0000-4000-8000-000000000001",
            prevHash: null,
            sequencedAt: ISSUED_AT,
            visible: true,
          },
          {
            leafHash: HASH_B,
            leafIndex: 1,
            visible: false,
          },
        ],
        hasMore: true,
        logId: LOG_ID,
        nextStartIndex: 2,
        startIndex: 0,
        treeSize: 5,
        twoFactorWithheldOrganizationIds: [],
      }),
    ).toBe(true);
    expect(
      isListTransparencyEntriesOperationResponse({
        entries: [
          {
            leafHash: HASH_B,
            leafIndex: 2,
            visible: false,
          },
        ],
        hasMore: false,
        logId: LOG_ID,
        nextStartIndex: null,
        startIndex: 0,
        treeSize: 5,
        twoFactorWithheldOrganizationIds: [],
      }),
    ).toBe(false);
  });
});
