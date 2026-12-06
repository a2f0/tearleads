import { expect, test } from "bun:test";
import { DOCUMENT_SYNC_CONTENT_KEY_EPOCH_AHEAD_ERROR_CODE } from "@tearleads/validators/response";
import { MAX_DOCUMENT_CONTENT_KEY_EPOCH } from "@tearleads/validators/util";
import { planDocumentContentKeyEpoch } from "./documentContentKeyEpochPlan";

const INITIAL_MUST_BE_ONE = "Document initial content key epoch must be 1";
const MUST_ADVANCE_BY_ONE = "Document content key epoch must advance by 1";
const EXCEEDS_CAP = `Document content key epoch exceeds MAX_DOCUMENT_CONTENT_KEY_EPOCH (${MAX_DOCUMENT_CONTENT_KEY_EPOCH})`;
const STALE = "Document content key epoch is stale";
const LINK_CANNOT_ROTATE = "Document link cannot rotate the content key";
const MUST_ROTATE =
  "Document content key epoch must rotate after target key material changes";

function plan(
  contentKeyEpoch: number,
  latestContentKeyEpoch: number | null,
  targetsStillCurrent: boolean,
  forbidRotationWhenTargetsCurrent = false,
): {
  readonly code: string | undefined;
  readonly outcome: string;
  readonly status: number | null;
  readonly targetChecks: number;
} {
  let targetChecks = 0;
  try {
    const { kind } = planDocumentContentKeyEpoch({
      contentKeyEpoch,
      forbidRotationWhenTargetsCurrent,
      latestContentKeyEpoch,
      latestTargetsStillCurrent: () => {
        targetChecks += 1;
        return targetsStillCurrent;
      },
    });
    return { code: undefined, outcome: kind, status: null, targetChecks };
  } catch (error) {
    return {
      code:
        typeof error === "object" &&
        error !== null &&
        "code" in error &&
        typeof error.code === "string"
          ? error.code
          : undefined,
      outcome: error instanceof Error ? error.message : String(error),
      status:
        typeof error === "object" && error !== null && "status" in error
          ? Number(error.status)
          : null,
      targetChecks,
    };
  }
}

test.each<
  [number, number | null, boolean, boolean, string, number | null, number]
>([
  [1, null, true, false, "first", null, 0],
  [1, null, false, false, "first", null, 0],
  [2, null, true, false, INITIAL_MUST_BE_ONE, 400, 0],
  [2, null, false, false, INITIAL_MUST_BE_ONE, 400, 0],
  [1, 2, true, false, STALE, 409, 0],
  [1, 2, false, false, STALE, 409, 0],
  [2, 2, true, false, "carry", null, 1],
  [2, 2, false, false, MUST_ROTATE, 409, 1],
  [2, 2, true, true, "carry", null, 1],
  [2, 2, false, true, MUST_ROTATE, 409, 1],
  [3, 2, true, false, "rotate", null, 0],
  [3, 2, false, false, "rotate", null, 0],
  [3, 2, true, true, LINK_CANNOT_ROTATE, 409, 1],
  [3, 2, false, true, "rotate", null, 1],
  [4, 2, true, false, MUST_ADVANCE_BY_ONE, 400, 0],
  [4, 2, false, false, MUST_ADVANCE_BY_ONE, 400, 0],
  [4, 2, false, true, MUST_ADVANCE_BY_ONE, 400, 0],
  [MAX_DOCUMENT_CONTENT_KEY_EPOCH + 1, null, true, false, EXCEEDS_CAP, 400, 0],
  [
    MAX_DOCUMENT_CONTENT_KEY_EPOCH + 1,
    MAX_DOCUMENT_CONTENT_KEY_EPOCH,
    true,
    false,
    EXCEEDS_CAP,
    400,
    0,
  ],
])(
  "epoch %p over latest %p (targets current: %p, link guard: %p) -> %p (status %p)",
  (epoch, latest, targetsStillCurrent, forbidRotationWhenTargetsCurrent, outcome, status, targetChecks) => {
    expect(
      plan(
        epoch,
        latest,
        targetsStillCurrent,
        forbidRotationWhenTargetsCurrent,
      ),
    ).toEqual({
      code:
        outcome === MUST_ADVANCE_BY_ONE
          ? DOCUMENT_SYNC_CONTENT_KEY_EPOCH_AHEAD_ERROR_CODE
          : undefined,
      outcome,
      status,
      targetChecks,
    });
  },
);
