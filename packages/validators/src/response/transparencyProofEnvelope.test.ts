import { describe, expect, test } from "bun:test";
import { UNCOMPARABLE } from "../brokenCopies.testUtils";
import {
  KNOWN_TRANSPARENCY_CHECKPOINTS_HEADER_KEY,
  OptionalKnownTransparencyCheckpointsHeadersSchema,
  parseKnownTransparencyCheckpointsHeader,
} from "../request";
import {
  type TransparencyCheckpointResponse,
  type TransparencyProofEnvelope,
  TransparencyProofEnvelopeSchema,
} from ".";

const LOG_A = "transparency.tearleads.com/v1/staging";
const LOG_B = "transparency.tearleads.com/v1/staging/shards/org-alpha";

function makeCheckpoint(
  logId: string,
  treeSize: number,
  fill: string,
): TransparencyCheckpointResponse {
  return {
    c2spNoteSignature: null,
    issuedAt: "2026-12-29T12:00:00.000Z",
    logId,
    logKeyFingerprint: fill.repeat(64),
    logRoot: fill.repeat(64),
    mapRoot: null,
    signature: Buffer.alloc(4627, 0x11).toString("base64"),
    treeSize,
    version: 1,
    witnessCosignatures: [],
  };
}

function makeEnvelope(): TransparencyProofEnvelope {
  return {
    logs: [
      {
        clientConsistencyProof: [],
        clientWitnessConsistencyProof: [],
        currentCheckpoint: makeCheckpoint(LOG_A, 3, "a"),
        inclusions: [
          {
            auditPath: ["b".repeat(64)],
            leafHash: "c".repeat(64),
            leafIndex: 2,
          },
        ],
        logId: LOG_A,
        witnessConsistencyProof: ["d".repeat(64)],
        witnessedCheckpoint: makeCheckpoint(LOG_A, 2, "e"),
      },
    ],
  };
}

describe("knownCheckpoints header and transparencyProof envelope schemas", () => {
  test("parses valid X-Tearleads-Known-Checkpoints and rejects invalid entries", () => {
    const validRaw = JSON.stringify({
      [LOG_A]: { seenTreeSize: 5, witnessedTreeSize: 3 },
      [LOG_B]: { seenTreeSize: 0, witnessedTreeSize: 0 },
    });
    expect(parseKnownTransparencyCheckpointsHeader(validRaw)).toEqual({
      [LOG_A]: { seenTreeSize: 5, witnessedTreeSize: 3 },
      [LOG_B]: { seenTreeSize: 0, witnessedTreeSize: 0 },
    });
    expect(
      OptionalKnownTransparencyCheckpointsHeadersSchema.safeParse({
        [KNOWN_TRANSPARENCY_CHECKPOINTS_HEADER_KEY]: validRaw,
      }).success,
    ).toBe(true);
    expect(
      OptionalKnownTransparencyCheckpointsHeadersSchema.safeParse({}).success,
    ).toBe(true);

    const invalidHeaders = [
      "",
      "not-json",
      "[]",
      JSON.stringify({ [LOG_A]: { seenTreeSize: 2, witnessedTreeSize: 3 } }),
      JSON.stringify({ [LOG_A]: { seenTreeSize: -1, witnessedTreeSize: 0 } }),
      JSON.stringify({
        [LOG_A]: { seenTreeSize: UNCOMPARABLE, witnessedTreeSize: 1 },
      }),
      JSON.stringify({
        "https://bad-origin": { seenTreeSize: 1, witnessedTreeSize: 0 },
      }),
      JSON.stringify(
        Object.fromEntries(
          Array.from({ length: 65 }, (_, index) => [
            `transparency.tearleads.com/v1/test/${index}`,
            { seenTreeSize: 1, witnessedTreeSize: 0 },
          ]),
        ),
      ),
    ];
    for (const raw of invalidHeaders) {
      expect(parseKnownTransparencyCheckpointsHeader(raw)).toBeNull();
      expect(
        OptionalKnownTransparencyCheckpointsHeadersSchema.safeParse({
          [KNOWN_TRANSPARENCY_CHECKPOINTS_HEADER_KEY]: raw,
        }).success,
      ).toBe(false);
    }
  });

  test("validates multi-log TransparencyProofEnvelope and enforces invariants", () => {
    const valid = makeEnvelope();
    expect(TransparencyProofEnvelopeSchema.safeParse(valid).success).toBe(true);

    // Duplicate logId is refused.
    expect(
      TransparencyProofEnvelopeSchema.safeParse({
        logs: [valid.logs[0], valid.logs[0]],
      }).success,
    ).toBe(false);

    // Mismatched checkpoint logId is refused.
    const base = valid.logs[0];
    if (!base) {
      throw new Error("expected bundle fixture");
    }
    expect(
      TransparencyProofEnvelopeSchema.safeParse({
        logs: [
          {
            ...base,
            currentCheckpoint: makeCheckpoint(LOG_B, 3, "a"),
          },
        ],
      }).success,
    ).toBe(false);

    // witnessedCheckpoint.treeSize > currentCheckpoint.treeSize is refused.
    expect(
      TransparencyProofEnvelopeSchema.safeParse({
        logs: [
          {
            ...base,
            currentCheckpoint: makeCheckpoint(LOG_A, 1, "a"),
            witnessedCheckpoint: makeCheckpoint(LOG_A, 2, "e"),
          },
        ],
      }).success,
    ).toBe(false);
  });
});
