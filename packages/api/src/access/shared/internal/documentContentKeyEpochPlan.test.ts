import { expect, test } from "bun:test";
import { MAX_DOCUMENT_CONTENT_KEY_EPOCH } from "@tearleads/validators/util";
import { planDocumentContentKeyEpoch } from "./documentContentKeyEpochPlan";

const INITIAL_MUST_BE_ONE = "Document initial content key epoch must be 1";
const MUST_ADVANCE_BY_ONE = "Document content key epoch must advance by 1";
const EXCEEDS_CAP = `Document content key epoch exceeds MAX_DOCUMENT_CONTENT_KEY_EPOCH (${MAX_DOCUMENT_CONTENT_KEY_EPOCH})`;
const STALE = "Document content key epoch is stale";
const MUST_ROTATE =
  "Document content key epoch must rotate after target key material changes";

function plan(
  contentKeyEpoch: number,
  latestContentKeyEpoch: number | null,
  targetsStillCurrent: boolean,
): {
  readonly outcome: string;
  readonly status: number | null;
  readonly targetChecks: number;
} {
  let targetChecks = 0;
  try {
    const { kind } = planDocumentContentKeyEpoch({
      contentKeyEpoch,
      latestContentKeyEpoch,
      latestTargetsStillCurrent: () => {
        targetChecks += 1;
        return targetsStillCurrent;
      },
    });
    return { outcome: kind, status: null, targetChecks };
  } catch (error) {
    return {
      outcome: error instanceof Error ? error.message : String(error),
      status:
        typeof error === "object" && error !== null && "status" in error
          ? Number(error.status)
          : null,
      targetChecks,
    };
  }
}

test.each<[number, number | null, boolean, string, number | null, number]>([
  [1, null, true, "first", null, 0],
  [1, null, false, "first", null, 0],
  [2, null, true, INITIAL_MUST_BE_ONE, 400, 0],
  [2, null, false, INITIAL_MUST_BE_ONE, 400, 0],
  [1, 2, true, STALE, 409, 0],
  [1, 2, false, STALE, 409, 0],
  [2, 2, true, "carry", null, 1],
  [2, 2, false, MUST_ROTATE, 409, 1],
  [3, 2, true, "rotate", null, 0],
  [3, 2, false, "rotate", null, 0],
  [4, 2, true, MUST_ADVANCE_BY_ONE, 400, 0],
  [4, 2, false, MUST_ADVANCE_BY_ONE, 400, 0],
  [MAX_DOCUMENT_CONTENT_KEY_EPOCH + 1, null, true, EXCEEDS_CAP, 400, 0],
  [
    MAX_DOCUMENT_CONTENT_KEY_EPOCH + 1,
    MAX_DOCUMENT_CONTENT_KEY_EPOCH,
    true,
    EXCEEDS_CAP,
    400,
    0,
  ],
])(
  "epoch %p over latest %p (targets current: %p) -> %p (status %p)",
  (epoch, latest, targetsStillCurrent, outcome, status, targetChecks) => {
    expect(plan(epoch, latest, targetsStillCurrent)).toEqual({
      outcome,
      status,
      targetChecks,
    });
  },
);
