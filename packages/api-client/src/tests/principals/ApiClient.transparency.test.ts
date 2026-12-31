import { expect } from "bun:test";
import { HttpResponse, http } from "msw";
import {
  apiBaseUrl,
  type CapturedHttpCall,
  captureHttpCall,
  server,
  testApiClient,
} from "../../../test/helpers/apiClientTestHarness";
import { ApiClient } from "../../ApiClient";

const LOG_ID = "transparency.tearleads.com/v1/prod";
const ENCODED_LOG_ID = encodeURIComponent(LOG_ID);
const HASH_A = "a".repeat(64);
const HASH_B = "b".repeat(64);
const ISSUED_AT = "2026-12-29T00:00:00.000Z";

function registerGetJson(
  calls: CapturedHttpCall[],
  path: string,
  payload: Record<string, unknown>,
) {
  return http.get(`${apiBaseUrl}${path}`, async ({ request }) => {
    calls.push(await captureHttpCall(request));
    return HttpResponse.json(payload);
  });
}

testApiClient(
  "transparency read methods send encoded paths, queries, and validate responses",
  async () => {
    const calls: CapturedHttpCall[] = [];
    server.use(
      registerGetJson(calls, "/transparency/logs/:logId/checkpoint", {
        c2spLogVkey: null,
        genesisLogRoot: HASH_A,
        genesisTreeSize: 0,
        logId: LOG_ID,
        logKeyFingerprint: HASH_B,
        sequencedTreeSize: 2,
        signedCheckpoint: {
          c2spNoteSignature: null,
          issuedAt: ISSUED_AT,
          logId: LOG_ID,
          logKeyFingerprint: HASH_B,
          logRoot: HASH_A,
          mapRoot: null,
          signature: "sig",
          treeSize: 2,
          version: 1,
          witnessCosignatures: [],
        },
        signedTreeSize: 2,
        sourceCheckpoint: null,
        status: "active",
        witnessedAt: null,
        witnessedCheckpoint: null,
        witnessedTreeSize: 0,
      }),
      registerGetJson(
        calls,
        "/transparency/logs/:logId/tiles/:tileLevel/:tileIndex",
        {
          hashesHex: `${HASH_A}${HASH_B}`,
          logId: LOG_ID,
          tileIndex: 0,
          tileLevel: 0,
          tileWidth: 2,
        },
      ),
      registerGetJson(calls, "/transparency/logs/:logId/proofs/inclusion", {
        auditPath: [HASH_B],
        leafHash: HASH_A,
        leafIndex: 0,
        logId: LOG_ID,
        treeSize: 2,
      }),
      registerGetJson(calls, "/transparency/logs/:logId/proofs/consistency", {
        firstTreeSize: 1,
        logId: LOG_ID,
        nodeHashes: [HASH_A, HASH_B],
        secondTreeSize: 2,
      }),
      registerGetJson(calls, "/transparency/logs/:logId/entries", {
        entries: [
          { leafHash: HASH_A, leafIndex: 0, visible: false },
          {
            canonicalLeafJson: '{"version":1}',
            isTerminal: true,
            leafHash: HASH_B,
            leafIndex: 1,
            leafKind: "root_identity_pop",
            lineageHash: HASH_A,
            objectKey: "user:00000000-0000-4000-8000-000000000001",
            prevHash: null,
            sequencedAt: ISSUED_AT,
            visible: true,
          },
        ],
        hasMore: false,
        logId: LOG_ID,
        nextStartIndex: null,
        startIndex: 0,
        treeSize: 2,
        twoFactorWithheldOrganizationIds: [],
      }),
    );

    const client = new ApiClient(apiBaseUrl);
    client.setAuthToken("session-token");

    const checkpoint = await client.getTransparencyCheckpointResult(LOG_ID);
    expect(checkpoint.ok).toBe(true);
    if (checkpoint.ok) {
      expect(checkpoint.data.signedTreeSize).toBe(2);
    }

    const tile = await client.getTransparencyTileResult(LOG_ID, 0, 0, {
      width: 2,
    });
    expect(tile.ok).toBe(true);
    if (tile.ok) {
      expect(tile.data.tileWidth).toBe(2);
    }

    const inclusion = await client.getTransparencyInclusionProofResult(LOG_ID, {
      leafHash: HASH_A,
      treeSize: 2,
    });
    expect(inclusion.ok).toBe(true);
    if (inclusion.ok) {
      expect(inclusion.data.auditPath).toEqual([HASH_B]);
    }

    const consistency = await client.getTransparencyConsistencyProofResult(
      LOG_ID,
      { first: 1, second: 2 },
    );
    expect(consistency.ok).toBe(true);
    if (consistency.ok) {
      expect(consistency.data.nodeHashes).toEqual([HASH_A, HASH_B]);
    }

    const entries = await client.listTransparencyEntriesResult(LOG_ID, {
      limit: 10,
      start: 0,
    });
    expect(entries.ok).toBe(true);
    if (entries.ok) {
      expect(entries.data.entries).toHaveLength(2);
      expect(entries.data.entries[0]?.visible).toBe(false);
      expect(entries.data.entries[1]?.visible).toBe(true);
    }

    expect(calls.map((call) => `${call.method} ${call.url}`)).toEqual([
      `GET ${apiBaseUrl}/transparency/logs/${ENCODED_LOG_ID}/checkpoint`,
      `GET ${apiBaseUrl}/transparency/logs/${ENCODED_LOG_ID}/tiles/0/0?width=2`,
      `GET ${apiBaseUrl}/transparency/logs/${ENCODED_LOG_ID}/proofs/inclusion?leafHash=${HASH_A}&treeSize=2`,
      `GET ${apiBaseUrl}/transparency/logs/${ENCODED_LOG_ID}/proofs/consistency?first=1&second=2`,
      `GET ${apiBaseUrl}/transparency/logs/${ENCODED_LOG_ID}/entries?limit=10&start=0`,
    ]);
    expect(calls[4]?.authorization).toBe("Bearer session-token");
  },
);
