import { expect } from "bun:test";
import type { DocumentSyncRequest } from "@tearleads/validators/request";
import { DOCUMENT_SYNC_ERROR_CODES } from "@tearleads/validators/response";
import {
  createSyncPullPageResponse,
  resolveSyncPullPagePlan,
} from "../../../src/workflows/documents/mutations/syncPullPagination";

export const PULL_AFTER_UPDATE_ID = "11111111-1111-4111-8111-111111111111";
export const PULL_UPPER_BOUND_UPDATE_ID =
  "22222222-2222-4222-8222-222222222222";
export const PULL_LATER_UPDATE_ID = "33333333-3333-4333-8333-333333333333";
export const PULL_CURSOR_HMAC_KEY =
  "tearleads-test-document-sync-cursor-hmac-key";
export const PULL_IDENTITY = {
  contentKeyEpoch: 3,
  documentId: "document-1",
  linkSetManifestHash: "manifest-3",
  targetHash: "targets-3",
};
const PULL_DEFAULT_UPPER_BOUND = {
  id: PULL_UPPER_BOUND_UPDATE_ID,
  sequence: 42,
};

/** The document holds half as many updates as the global sequence. */
const defaultCountUpdatesThrough = async (sequence: number) => sequence / 2;

const defaultResolveCursorBounds = async () => ({
  afterSequence: 12,
  upperBoundSequence: 42,
});

export function createPullSyncRequest(
  overrides: Partial<DocumentSyncRequest> = {},
): DocumentSyncRequest {
  return {
    contentKeyEpoch: 3,
    expectedLinkSetManifestHash: "manifest-3",
    expectedTargetHash: "targets-3",
    localVersionVector: null,
    outgoingUpdates: [],
    supportsPullPagination: true,
    ...overrides,
  };
}

type ResolvePlanInput = Parameters<typeof resolveSyncPullPagePlan>[0];

export function resolvePullPlan(
  overrides: Partial<ResolvePlanInput> = {},
): ReturnType<typeof resolveSyncPullPagePlan> {
  return resolveSyncPullPagePlan({
    countUpdatesThrough: defaultCountUpdatesThrough,
    cursorHmacKey: PULL_CURSOR_HMAC_KEY,
    identity: PULL_IDENTITY,
    request: createPullSyncRequest(),
    resolveCursorBounds: defaultResolveCursorBounds,
    upperBound: PULL_DEFAULT_UPPER_BOUND,
    ...overrides,
  });
}

export async function createFirstPullPage(
  overrides: {
    readonly countUpdatesThrough?: ResolvePlanInput["countUpdatesThrough"];
    readonly lastUpdateId?: string;
    readonly upperBound?: ResolvePlanInput["upperBound"];
  } = {},
) {
  const plan = await resolvePullPlan({
    ...(overrides.countUpdatesThrough === undefined
      ? {}
      : { countUpdatesThrough: overrides.countUpdatesThrough }),
    ...(overrides.upperBound === undefined
      ? {}
      : { upperBound: overrides.upperBound }),
  });
  const page = createSyncPullPageResponse({
    cursorHmacKey: PULL_CURSOR_HMAC_KEY,
    hasMore: true,
    identity: PULL_IDENTITY,
    lastUpdateId: overrides.lastUpdateId ?? PULL_AFTER_UPDATE_ID,
    plan,
  });
  if (!page.nextCursor) {
    throw new Error("Expected a pull continuation");
  }
  return { nextCursor: page.nextCursor, page, plan };
}

export function expectPullStateStale(
  work: Promise<unknown>,
  message?: string,
): Promise<void> {
  return expect(work).rejects.toMatchObject({
    code: DOCUMENT_SYNC_ERROR_CODES.stateStale,
    ...(message === undefined ? {} : { message }),
    status: 409,
  });
}
