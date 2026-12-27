import { expect, test } from "bun:test";
import { Buffer } from "node:buffer";
import type { DocumentSyncRequest } from "@tearleads/validators/request";
import {
  createFirstPullPage,
  createPullSyncRequest,
  expectPullStateStale,
  PULL_AFTER_UPDATE_ID,
  PULL_CURSOR_HMAC_KEY,
  PULL_IDENTITY,
  PULL_LATER_UPDATE_ID,
  PULL_UPPER_BOUND_UPDATE_ID,
  resolvePullPlan,
} from "../../../../test/helpers/documentWorkflows/syncPullFixtures";
import { DocumentUpdateReadError } from "../../../documents/documentUpdateStore";
import {
  assertSyncPullResponseFits,
  createSyncPullPageResponse,
} from "./syncPullPagination";

const EXPECTED_FROZEN_BOUND = {
  upperBoundSequence: 42,
  upperBoundUpdateCount: 21,
  upperBoundUpdateId: PULL_UPPER_BOUND_UPDATE_ID,
};

test("pull cursor retains the first page upper bound", async () => {
  const { nextCursor, plan } = await createFirstPullPage();
  expect(plan).toEqual({
    afterSequence: 0,
    ...EXPECTED_FROZEN_BOUND,
  });

  const normalCursorWire = JSON.parse(
    Buffer.from(nextCursor, "base64url").toString("utf8"),
  ) as unknown[];
  expect(normalCursorWire).toHaveLength(8);
  expect(normalCursorWire[0]).toBe(1);
  expect(
    await resolvePullPlan({
      request: createPullSyncRequest({ pullCursor: nextCursor }),
      upperBound: { id: crypto.randomUUID(), sequence: 99 },
    }),
  ).toEqual({
    afterSequence: 12,
    ...EXPECTED_FROZEN_BOUND,
  });
});

test("a processed cursor skips judged updates on continuation pages, within the frozen bound", async () => {
  const { nextCursor } = await createFirstPullPage();
  const continuation = (processedThroughSequence: number) =>
    resolvePullPlan({
      processedThroughSequence,
      request: createPullSyncRequest({ pullCursor: nextCursor }),
      upperBound: { id: PULL_LATER_UPDATE_ID, sequence: 99 },
    });

  // Past the continuation's position: start after what the reader judged.
  expect(await continuation(30)).toEqual({
    afterSequence: 30,
    ...EXPECTED_FROZEN_BOUND,
  });
  // Behind it: the continuation's position stands.
  expect(await continuation(5)).toEqual({
    afterSequence: 12,
    ...EXPECTED_FROZEN_BOUND,
  });
  // Past the frozen bound: the page ends at the bound, never beyond it.
  expect(await continuation(60)).toEqual({
    afterSequence: 42,
    ...EXPECTED_FROZEN_BOUND,
  });
});

test("pull cursor fails stale when key state rotates", async () => {
  const { nextCursor } = await createFirstPullPage();

  await expectPullStateStale(
    resolvePullPlan({
      identity: { ...PULL_IDENTITY, contentKeyEpoch: 4 },
      request: createPullSyncRequest({ pullCursor: nextCursor }),
      upperBound: { id: crypto.randomUUID(), sequence: 99 },
    }),
  );
});

test("pull cursor rejects malformed requests", async () => {
  await expectPullStateStale(
    resolvePullPlan({
      request: createPullSyncRequest({ pullCursor: "not-a-cursor" }),
    }),
  );
});

test("pull cursor accepts stale-bundle reads pinned to the same bundle", async () => {
  expect(await resolvePullPlan()).toEqual({
    afterSequence: 0,
    ...EXPECTED_FROZEN_BOUND,
  });
});

test("final pull page has no continuation, and names the pull's upper bound", () => {
  expect(
    createSyncPullPageResponse({
      cursorHmacKey: PULL_CURSOR_HMAC_KEY,
      hasMore: false,
      identity: PULL_IDENTITY,
      lastUpdateId: PULL_UPPER_BOUND_UPDATE_ID,
      plan: {
        afterSequence: 12,
        ...EXPECTED_FROZEN_BOUND,
      },
    }),
  ).toEqual({
    hasMore: false,
    nextCursor: null,
    throughUpdateCount: 21,
    throughUpdateId: PULL_UPPER_BOUND_UPDATE_ID,
  });
});

test("pull response rejects an oversized serialized envelope", () => {
  expect(() =>
    assertSyncPullResponseFits({ oversized: "response" }, 8),
  ).toThrow("Document sync response exceeds the pull page byte ceiling");
});

test("pull cursor rejects a tampered frozen upper bound", async () => {
  const { nextCursor } = await createFirstPullPage();
  const wire = JSON.parse(
    Buffer.from(nextCursor, "base64url").toString("utf8"),
  ) as unknown[];
  wire[6] = PULL_LATER_UPDATE_ID;
  const tamperedCursor = Buffer.from(JSON.stringify(wire), "utf8").toString(
    "base64url",
  );

  await expectPullStateStale(
    resolvePullPlan({
      request: createPullSyncRequest({ pullCursor: tamperedCursor }),
      upperBound: { id: PULL_LATER_UPDATE_ID, sequence: 99 },
    }),
  );
});

test("pull cursor restarts stale when its stored bounds disappear", async () => {
  const { nextCursor } = await createFirstPullPage();

  await expectPullStateStale(
    resolvePullPlan({
      request: createPullSyncRequest({ pullCursor: nextCursor }),
      resolveCursorBounds: async () => {
        throw new DocumentUpdateReadError(
          "Document pull cursor is invalid",
          400,
        );
      },
    }),
  );
});

test("pull cursor restarts stale after the deployment key rotates", async () => {
  const { nextCursor } = await createFirstPullPage();

  await expectPullStateStale(
    resolvePullPlan({
      cursorHmacKey: "tearleads-rotated-document-sync-cursor-key",
      request: createPullSyncRequest({ pullCursor: nextCursor }),
    }),
  );
});

const SIGNATURE_SHAPE = "A".repeat(43);
const V1_WIRE = [
  1,
  3,
  "document-1",
  "manifest-3",
  "targets-3",
  PULL_AFTER_UPDATE_ID,
  PULL_UPPER_BOUND_UPDATE_ID,
  SIGNATURE_SHAPE,
];
const RETIRED_V2_WIRE = [2, "raw", ...V1_WIRE.slice(1, 7), SIGNATURE_SHAPE];

function withSlot(wire: readonly unknown[], index: number, value: unknown) {
  const copy = [...wire];
  copy[index] = value;
  return copy;
}

function pullWithDecodedCursor(payload: unknown) {
  return resolvePullPlan({
    request: createPullSyncRequest({
      pullCursor: Buffer.from(JSON.stringify(payload), "utf8").toString(
        "base64url",
      ),
    }),
  });
}

test("pull cursor rejects every malformed decoded tuple as invalid", async () => {
  const malformed: readonly unknown[] = [
    null,
    "cursor",
    7,
    {},
    { 0: 1, length: 8 },
    [],
    V1_WIRE.slice(0, 7),
    [...V1_WIRE, "extra"],
    RETIRED_V2_WIRE,
    withSlot(V1_WIRE, 0, 2),
    withSlot(V1_WIRE, 0, 3),
    withSlot(V1_WIRE, 0, "1"),
    ...[0, -1, 1.5, 2 ** 53, "3", null].map((epoch) =>
      withSlot(V1_WIRE, 1, epoch),
    ),
    withSlot(V1_WIRE, 2, 5),
    withSlot(V1_WIRE, 2, null),
    withSlot(V1_WIRE, 3, null),
    withSlot(V1_WIRE, 4, 4),
    withSlot(V1_WIRE, 5, "11111111-1111-1111-8111-111111111111"),
    withSlot(V1_WIRE, 5, 11),
    withSlot(V1_WIRE, 6, "not-a-uuid"),
    withSlot(V1_WIRE, 7, "A".repeat(42)),
    withSlot(V1_WIRE, 7, "A".repeat(44)),
    withSlot(V1_WIRE, 7, `${"A".repeat(42)}+`),
    withSlot(V1_WIRE, 7, 43),
  ];
  for (const payload of malformed) {
    await expectPullStateStale(
      pullWithDecodedCursor(payload),
      "Document pull cursor is invalid; restart the pull",
    );
  }
});

test("pull cursor passes well-formed unsigned tuples on to authentication", async () => {
  for (const payload of [
    V1_WIRE,
    withSlot(V1_WIRE, 2, ""),
    withSlot(V1_WIRE, 3, ""),
    withSlot(V1_WIRE, 4, ""),
    withSlot(V1_WIRE, 1, Number.MAX_SAFE_INTEGER),
  ]) {
    await expectPullStateStale(
      pullWithDecodedCursor(payload),
      "Document pull cursor authentication changed; restart the pull",
    );
  }
});

test("resolveSyncPullPagePlan rejects unpaginated requests with 400", async () => {
  const unpaginated = {
    ...createPullSyncRequest(),
    supportsPullPagination: false,
  } as unknown as DocumentSyncRequest;
  await expect(
    resolvePullPlan({
      request: unpaginated,
      upperBound: null,
    }),
  ).rejects.toMatchObject({
    message: "Paginated document pull support is required",
    status: 400,
  });
});

test("first page flags processedCursorMissing only when processedThroughUpdateId is absent", async () => {
  const missingPlan = await resolvePullPlan({
    processedThroughSequence: 0,
    request: createPullSyncRequest({
      processedThroughUpdateId: PULL_AFTER_UPDATE_ID,
    }),
  });
  expect(missingPlan.processedCursorMissing).toBe(true);
  expect(
    createSyncPullPageResponse({
      cursorHmacKey: PULL_CURSOR_HMAC_KEY,
      hasMore: false,
      identity: PULL_IDENTITY,
      lastUpdateId: PULL_UPPER_BOUND_UPDATE_ID,
      plan: missingPlan,
    }).processedCursorMissing,
  ).toBe(true);

  const presentPlan = await resolvePullPlan({
    processedThroughSequence: 12,
    request: createPullSyncRequest({
      processedThroughUpdateId: PULL_AFTER_UPDATE_ID,
    }),
  });
  expect(presentPlan.processedCursorMissing).toBeUndefined();
  expect(
    createSyncPullPageResponse({
      cursorHmacKey: PULL_CURSOR_HMAC_KEY,
      hasMore: false,
      identity: PULL_IDENTITY,
      lastUpdateId: PULL_UPPER_BOUND_UPDATE_ID,
      plan: presentPlan,
    }).processedCursorMissing,
  ).toBeUndefined();
  expect(
    createSyncPullPageResponse({
      cursorHmacKey: PULL_CURSOR_HMAC_KEY,
      hasMore: false,
      identity: PULL_IDENTITY,
      lastUpdateId: PULL_UPPER_BOUND_UPDATE_ID,
      plan: { ...presentPlan, committedVersionVector: "AA==" },
    }).committedVersionVector,
  ).toBe("AA==");
});
