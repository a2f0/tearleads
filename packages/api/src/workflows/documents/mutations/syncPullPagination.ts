import { Buffer } from "node:buffer";
import { createHmac, timingSafeEqual } from "node:crypto";
import type { DocumentSyncRequest } from "@tearleads/validators/request";
import type { DocumentSyncPullPageResponse } from "@tearleads/validators/response";
import {
  isUuidV4String,
  MAX_DOCUMENT_SYNC_RESPONSE_PAGE_BYTES,
} from "@tearleads/validators/util";
import { z } from "zod";
import {
  type DocumentUpdateCursorPosition,
  DocumentUpdateReadError,
} from "../../../documents/documentUpdateStore";
import { decodeCursor, encodeCursor } from "../../../utils/cursor";
import { DocumentMutationError, documentSyncStateStale } from "./errors";

interface SyncPullIdentity {
  readonly contentKeyEpoch: number;
  readonly documentId: string;
  readonly linkSetManifestHash: string;
  readonly targetHash: string;
}

interface SyncPullCursorPayload extends SyncPullIdentity {
  readonly afterUpdateId: string;
  readonly upperBoundUpdateId: string;
  readonly version: 1;
}

interface SyncPullCursor extends SyncPullCursorPayload {
  readonly signature: string;
}

type SyncPullCursorPayloadWire = readonly [
  version: 1,
  contentKeyEpoch: number,
  documentId: string,
  linkSetManifestHash: string,
  targetHash: string,
  afterUpdateId: string,
  upperBoundUpdateId: string,
];
type SyncPullCursorWire = readonly [
  ...payload: SyncPullCursorPayloadWire,
  signature: string,
];

const SYNC_PULL_CURSOR_HMAC_DOMAIN = "tearleads.document-sync-pull-cursor.v1";
const BASE64URL_SHA256_PATTERN = /^[A-Za-z0-9_-]{43}$/u;

/**
 * This cursor is an authenticated read-progress token, not an authorization
 * capability. Its HMAC binds the document/key identity and both storage bounds;
 * every continuation also re-runs document authorization and key-state checks,
 * and both update ids must resolve inside that authenticated document.
 *
 * `minLsn` and untracked-LSN support intentionally remain request consistency
 * controls rather than server authority. The SDK carries the prior response's
 * checkpoint and rejects LSN/mode regression; a caller that drops those checks
 * can only weaken its own read, not the fixed cursor snapshot or shared state.
 */

export interface SyncPullPagePlan {
  readonly afterSequence: number;
  /** Aggregated server committed frontier when requested or when cursor is missing. */
  readonly committedVersionVector?: string | undefined;
  /** True on the first page when `processedThroughUpdateId` was not found on the server. */
  readonly processedCursorMissing?: boolean | undefined;
  /** How many updates the document held through the upper bound. */
  readonly upperBoundUpdateCount: number;
  readonly upperBoundUpdateId: string | null;
  readonly upperBoundSequence: number;
}

export function assertSyncPullResponseFits(
  response: unknown,
  maxBytes = MAX_DOCUMENT_SYNC_RESPONSE_PAGE_BYTES,
): void {
  if (Buffer.byteLength(JSON.stringify(response), "utf8") > maxBytes) {
    throw new DocumentMutationError(
      "Document sync response exceeds the pull page byte ceiling",
      409,
    );
  }
}

function invalidPullCursor(): DocumentMutationError {
  return documentSyncStateStale(
    "Document pull cursor is invalid; restart the pull",
  );
}

const uuidV4Schema = z.string().refine(isUuidV4String);
const contentKeyEpochSchema = z.int().min(1);
const signatureSchema = z.string().regex(BASE64URL_SHA256_PATTERN);
const pullCursorBodySchemas = [
  contentKeyEpochSchema,
  z.string(),
  z.string(),
  z.string(),
  uuidV4Schema,
  uuidV4Schema,
  signatureSchema,
] as const;

/** Version 1 is exactly 8 slots. */
const PullCursorWireSchema = z.tuple([z.literal(1), ...pullCursorBodySchemas]);

type PullCursorBody = readonly [
  contentKeyEpoch: number,
  documentId: string,
  linkSetManifestHash: string,
  targetHash: string,
  afterUpdateId: string,
  upperBoundUpdateId: string,
  signature: string,
];

function pullCursorBody([
  contentKeyEpoch,
  documentId,
  linkSetManifestHash,
  targetHash,
  afterUpdateId,
  upperBoundUpdateId,
  signature,
]: PullCursorBody): Omit<SyncPullCursor, "version"> {
  return {
    afterUpdateId,
    contentKeyEpoch,
    documentId,
    linkSetManifestHash,
    signature,
    targetHash,
    upperBoundUpdateId,
  };
}

function parsePullCursor(value: unknown): SyncPullCursor | undefined {
  const parsed = PullCursorWireSchema.safeParse(value);
  if (!parsed.success) {
    return undefined;
  }
  const [version, ...body] = parsed.data;
  return { ...pullCursorBody(body), version };
}

function cursorPayloadWire(
  cursor: SyncPullCursorPayload,
): SyncPullCursorPayloadWire {
  return [
    1,
    cursor.contentKeyEpoch,
    cursor.documentId,
    cursor.linkSetManifestHash,
    cursor.targetHash,
    cursor.afterUpdateId,
    cursor.upperBoundUpdateId,
  ];
}

function signPullCursor(
  cursor: SyncPullCursorPayload,
  cursorHmacKey: string,
): string {
  return createHmac("sha256", cursorHmacKey)
    .update(SYNC_PULL_CURSOR_HMAC_DOMAIN, "utf8")
    .update("\0", "utf8")
    .update(JSON.stringify(cursorPayloadWire(cursor)), "utf8")
    .digest("base64url");
}

function cursorSignatureIsValid(
  cursor: SyncPullCursor,
  cursorHmacKey: string,
): boolean {
  const presented = Buffer.from(cursor.signature, "base64url");
  const expected = Buffer.from(
    signPullCursor(cursor, cursorHmacKey),
    "base64url",
  );
  return (
    presented.length === expected.length && timingSafeEqual(presented, expected)
  );
}

function encodePullCursor(
  cursor: SyncPullCursorPayload,
  cursorHmacKey: string,
): string {
  const signature = signPullCursor(cursor, cursorHmacKey);
  return encodeCursor([
    1,
    cursor.contentKeyEpoch,
    cursor.documentId,
    cursor.linkSetManifestHash,
    cursor.targetHash,
    cursor.afterUpdateId,
    cursor.upperBoundUpdateId,
    signature,
  ] satisfies SyncPullCursorWire);
}

function cursorMatchesIdentity(
  cursor: SyncPullCursor,
  identity: SyncPullIdentity,
): boolean {
  return (
    cursor.contentKeyEpoch === identity.contentKeyEpoch &&
    cursor.documentId === identity.documentId &&
    cursor.linkSetManifestHash === identity.linkSetManifestHash &&
    cursor.targetHash === identity.targetHash
  );
}

/**
 * Starts the pull after the reader's processed cursor: it already imported or
 * voided every update served to it up to there, and holds every other one.
 */
function afterProcessedCursor(
  plan: SyncPullPagePlan,
  processedThroughSequence: number,
): SyncPullPagePlan {
  const processed = Math.min(processedThroughSequence, plan.upperBoundSequence);
  return processed > plan.afterSequence
    ? { ...plan, afterSequence: processed }
    : plan;
}

async function resolveInitialUpperBoundUpdateCount(
  upperBound: DocumentUpdateCursorPosition | null,
  countUpdatesThrough: (upperBoundSequence: number) => Promise<number>,
): Promise<number> {
  if (upperBound === null) return 0;
  if (typeof upperBound.updateCount === "number") return upperBound.updateCount;
  return countUpdatesThrough(upperBound.sequence);
}

async function planInitialPullPage(input: {
  readonly countUpdatesThrough: (upperBoundSequence: number) => Promise<number>;
  readonly processedThroughSequence?: number | undefined;
  readonly request: DocumentSyncRequest;
  readonly upperBound: DocumentUpdateCursorPosition | null;
}): Promise<SyncPullPagePlan> {
  const processedThroughSequence = input.processedThroughSequence ?? 0;
  const processedCursorMissing =
    input.request.processedThroughUpdateId !== undefined &&
    processedThroughSequence === 0;
  return afterProcessedCursor(
    {
      afterSequence: 0,
      ...(processedCursorMissing ? { processedCursorMissing: true } : {}),
      upperBoundSequence: input.upperBound?.sequence ?? 0,
      upperBoundUpdateCount: await resolveInitialUpperBoundUpdateCount(
        input.upperBound,
        input.countUpdatesThrough,
      ),
      upperBoundUpdateId: input.upperBound?.id ?? null,
    },
    processedThroughSequence,
  );
}

export async function resolveSyncPullPagePlan(input: {
  readonly countUpdatesThrough: (upperBoundSequence: number) => Promise<number>;
  readonly cursorHmacKey: string | null;
  readonly identity: SyncPullIdentity;
  /** The commit position of the request's processed cursor, if any. */
  readonly processedThroughSequence?: number | undefined;
  readonly request: DocumentSyncRequest;
  readonly resolveCursorBounds: (input: {
    readonly afterUpdateId: string;
    readonly upperBoundUpdateId: string;
  }) => Promise<{
    readonly afterSequence: number;
    readonly upperBoundSequence: number;
  }>;
  readonly upperBound: DocumentUpdateCursorPosition | null;
}): Promise<SyncPullPagePlan> {
  if (input.request.supportsPullPagination !== true) {
    throw new DocumentMutationError(
      "Paginated document pull support is required",
      400,
    );
  }
  if (input.request.pullCursor === undefined) {
    return planInitialPullPage(input);
  }

  const cursor = decodeCursor(
    input.request.pullCursor,
    parsePullCursor,
    invalidPullCursor,
  );
  if (
    input.cursorHmacKey === null ||
    !cursorSignatureIsValid(cursor, input.cursorHmacKey)
  ) {
    throw documentSyncStateStale(
      "Document pull cursor authentication changed; restart the pull",
    );
  }
  if (!cursorMatchesIdentity(cursor, input.identity)) {
    throw documentSyncStateStale(
      "Document key state changed during paginated pull",
    );
  }
  let bounds: Awaited<ReturnType<typeof input.resolveCursorBounds>>;
  try {
    bounds = await input.resolveCursorBounds(cursor);
  } catch (error) {
    if (error instanceof DocumentUpdateReadError && error.status === 400) {
      throw documentSyncStateStale(
        "Document pull cursor bounds changed; restart the pull",
      );
    }
    throw error;
  }
  return afterProcessedCursor(
    {
      ...bounds,
      upperBoundUpdateCount: await input.countUpdatesThrough(
        bounds.upperBoundSequence,
      ),
      upperBoundUpdateId: cursor.upperBoundUpdateId,
    },
    input.processedThroughSequence ?? 0,
  );
}

export function createSyncPullPageResponse(input: {
  readonly cursorHmacKey: string | null;
  readonly hasMore: boolean;
  readonly identity: SyncPullIdentity;
  readonly lastUpdateId: string | null;
  readonly plan: SyncPullPagePlan;
}): DocumentSyncPullPageResponse {
  let nextCursor: string | null = null;
  if (input.hasMore) {
    const afterUpdateId = input.lastUpdateId;
    const upperBoundUpdateId = input.plan.upperBoundUpdateId;
    if (afterUpdateId === null || upperBoundUpdateId === null) {
      throw new Error("Paginated document pull continuation is missing bounds");
    }
    if (input.cursorHmacKey === null) {
      throw new Error(
        "Paginated document pull continuation signing is unavailable",
      );
    }
    nextCursor = encodePullCursor(
      {
        ...input.identity,
        afterUpdateId,
        upperBoundUpdateId,
        version: 1,
      },
      input.cursorHmacKey,
    );
  }
  return {
    ...(input.plan.committedVersionVector !== undefined
      ? { committedVersionVector: input.plan.committedVersionVector }
      : {}),
    hasMore: input.hasMore,
    nextCursor,
    ...(input.plan.processedCursorMissing
      ? { processedCursorMissing: true }
      : {}),
    throughUpdateCount: input.plan.upperBoundUpdateCount,
    throughUpdateId: input.plan.upperBoundUpdateId,
  };
}
