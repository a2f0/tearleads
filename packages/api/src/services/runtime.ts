import { db } from "@tearleads/api-shared/postgres";
import type { BlobObjectStore } from "../adapters/blobObjectStore";
import { createDefaultBlobObjectStore } from "../adapters/defaultBlobObjectStore";
import {
  del,
  get,
  getdel,
  incrementWindow,
  set,
} from "../adapters/keyValueStore";
import { publish } from "../adapters/pubSub";
import { readApiIdentityTrustDomain } from "../apiIdentityTrustDomain";
import { readApiTransparencyLogId } from "../apiTransparencyLogId";
import { reportBackgroundFailure } from "../diagnostics/reportBackgroundFailure";
import {
  createSession,
  destroyUserSession,
  type IssuedSession,
} from "../middleware/session";
import type { PublishedRealtimeEvent } from "../realtime/publishedRealtimeEvents";
import { readDocumentSyncCursorHmacKey } from "../utils/serverSecrets";
import type { SessionCreateInput } from "../validators/session";
import type { TransparencyLogSigningKeyConfig } from "../workflows/transparency/config";
import type { SequenceFailureReporter } from "../workflows/transparency/sequenceSweep";

export interface KeyValueStore {
  del: (key: string) => Promise<void>;
  get: (key: string) => Promise<string | null>;
  getdel: (key: string) => Promise<string | null>;
  incrementWindow: (key: string, windowSeconds: number) => Promise<number>;
  set: (key: string, value: string, ttlSeconds?: number) => Promise<void>;
}

export interface EventPublisher {
  publish: (event: PublishedRealtimeEvent) => Promise<void>;
}

export interface SessionTokenIssuer {
  createSession: (data: SessionCreateInput) => Promise<IssuedSession>;
  /** Revokes one session the issuer created; false when it was already gone. */
  revokeSession: (input: {
    sessionId: string;
    userId: string;
  }) => Promise<boolean>;
}

export interface ApiServiceRuntime {
  readonly identityTrustDomain: string | null;
  readonly reportTransparencyFailure?: SequenceFailureReporter | undefined;
  readonly transparencyLogId?: string | null | undefined;
  readonly transparencySigningKeys?:
    | ReadonlyMap<string, TransparencyLogSigningKeyConfig>
    | undefined;
  blobObjectStore: BlobObjectStore;
  db: typeof db;
  documentSyncCursorHmacKey: string;
  eventPublisher: EventPublisher;
  keyValueStore: KeyValueStore;
  sessionTokenIssuer: SessionTokenIssuer;
}

function buildDefaultApiServiceRuntime(): ApiServiceRuntime {
  const transparencyLogId = readApiTransparencyLogId();
  return {
    identityTrustDomain: readApiIdentityTrustDomain(),
    reportTransparencyFailure: reportBackgroundFailure,
    ...(transparencyLogId === null ? {} : { transparencyLogId }),
    blobObjectStore: createDefaultBlobObjectStore(),
    db,
    documentSyncCursorHmacKey: readDocumentSyncCursorHmacKey(),
    eventPublisher: { publish },
    keyValueStore: { del, get, getdel, incrementWindow, set },
    sessionTokenIssuer: { createSession, revokeSession: destroyUserSession },
  };
}

let memoizedDefaultApiServiceRuntime: ApiServiceRuntime | undefined;

/**
 * The process-wide default runtime, built on first use rather than at module
 * import — so importing this module (for its types or `createSession`) does not
 * construct an S3 client or read blob-store env. The build happens once at
 * composition-root assembly and is shared thereafter.
 */
export function getDefaultApiServiceRuntime(): ApiServiceRuntime {
  memoizedDefaultApiServiceRuntime ??= buildDefaultApiServiceRuntime();
  return memoizedDefaultApiServiceRuntime;
}
