import type {
  DocumentAttributionRangesQuery,
  HttpOperation,
  HttpOperationMethod,
} from "@tearleads/validators/operation";
import type {
  DocumentBaselineStageErrorCode,
  DocumentPeerFrontier,
  ReferencedPrincipalStateResponse,
  WriterProjectionListing,
} from "@tearleads/validators/response";
import type { boundedMetadata, MetadataLimit } from "./boundedMetadataResponse";
import type { ApiNetworkError } from "./networkFailure";
import type {
  ResourceRequestActivity,
  resourceRequestActivity,
} from "./resourceRequestActivity";

export type HttpMethod = HttpOperationMethod;
export type RequestBody = BodyInit;

export type ListDocumentEditAttributionRangesOptions = Omit<
  DocumentAttributionRangesQuery,
  "cursor"
> & {
  cursor?: DocumentAttributionRangesQuery["cursor"] | null;
};

export const privateRead = Symbol("privateRead");

export interface RequestResultOptions {
  /** Report this caller-owned read through its result while preserving shared request diagnostics. */
  readonly [privateRead]?: boolean;
  readonly [boundedMetadata]?: MetadataLimit | undefined;
  readonly [resourceRequestActivity]?: ResourceRequestActivity;
  /** Checked at dispatch, on renewal and before handling the response. */
  readonly stillCurrent?: (() => boolean) | undefined;
  readonly signal?: AbortSignal | undefined;
  /** Expected target for a declared 402; mismatched response identities fail closed. */
  readonly expectedPaymentRequiredOrganizationId?: string | undefined;
  readonly headers?: Record<string, string> | undefined;
  readonly reportErrors?: boolean | undefined;
  /** Called after this request or a concurrent request renews the same session. */
  readonly onSessionRenewed?: (() => void) | undefined;
  readonly retryOnSessionExpired?: boolean | "renew-only" | undefined;
  /**
   * Writer-projection reads only: where a listing placed the container, so
   * an unplaced container can cite its listed parent's held bytes. It
   * changes which hashes the read cites, never what the read accepts.
   */
  readonly projectionListing?: WriterProjectionListing | undefined;
  /**
   * Group creates, group policy commits and shares only: the organization
   * read-model cursor the caller holds. The response then carries the
   * read-model delta from it when the commit advanced from that cursor.
   */
  readonly readModelCursor?: string | undefined;
}

export type OperationRequestFn = <T>(
  path: string,
  validator: (value: unknown) => value is T,
  method: HttpMethod,
  body: RequestBody | undefined,
  options: RequestResultOptions | undefined,
  failureOperation: HttpOperation,
) => Promise<T | null>;

export type OperationRequestResultFn = <T>(
  path: string,
  validator: (value: unknown) => value is T,
  method: HttpMethod,
  body: RequestBody | undefined,
  options: RequestResultOptions | undefined,
  failureOperation: HttpOperation,
) => Promise<RequestResult<T>>;

export type RequestFailureKind =
  | "storage"
  | "http"
  | "network"
  | "json"
  | "shape"
  | "cancelled"
  | "outcome-unknown";

export interface RequestFailure {
  readonly code?: string | undefined;
  readonly kind: RequestFailureKind;
  readonly message: string;
  readonly method: HttpMethod;
  /** Set when the fetch itself threw: what the client could observe, without secrets. */
  readonly networkError?: ApiNetworkError | undefined;
  readonly ok: false;
  readonly path: string;
  readonly report: () => void;
  readonly status: number | null;
  readonly statusText: string;
  readonly stalePrincipalHeads?: ReferencedPrincipalStateResponse[] | undefined;
  /**
   * With `document_sync_peer_owned`: each peer the sync extended that another
   * user owns, with the frontier committed on it; at most
   * `MAX_DOCUMENT_PEER_FRONTIERS`, and a retry names any others.
   */
  readonly peerFrontiers?: readonly DocumentPeerFrontier[] | undefined;
  /**
   * With `document_sync_baseline_group_invalid` on a request that commits a
   * staged rotation baseline: what the refusal means for the stage.
   */
  readonly baselineStageCode?: DocumentBaselineStageErrorCode | undefined;
  /**
   * With `document_baseline_stage_segment_out_of_order`: the index the stage
   * expects next.
   */
  readonly nextSegmentIndex?: number | undefined;
  /**
   * With `document_baseline_stage_limit_reached`: the caller's open stages,
   * so a writer can abandon one it no longer uploads.
   */
  readonly openStages?:
    | readonly {
        readonly baselineId: string;
        readonly documentId: string;
        readonly expiresAt: string;
      }[]
    | undefined;
  /**
   * With `container_descendant_rekeys_required`, the full owed set, parent-first;
   * with `container_descendant_rekeys_inaccessible`, its unwritable subset.
   * A hint, never authority; verify each container before signing for it.
   */
  readonly requiredContainerIds?: readonly string[] | undefined;
  /**
   * An uncoded container-create 409: the organization already holds the
   * create's system slot, so the same create never succeeds.
   */
  readonly systemSlotTaken?: true | undefined;
}

export interface RequestSuccess<T> {
  readonly data: T;
  readonly ok: true;
}

export type RequestResult<T> = RequestFailure | RequestSuccess<T>;

export type RequestFailureHints = Pick<
  RequestFailure,
  | "baselineStageCode"
  | "nextSegmentIndex"
  | "openStages"
  | "peerFrontiers"
  | "requiredContainerIds"
  | "stalePrincipalHeads"
  | "systemSlotTaken"
>;

export interface ResponseRequestValidationFailureInput {
  readonly code?: string | undefined;
  readonly hints?: RequestFailureHints | undefined;
  readonly kind: RequestFailureKind;
  readonly message: string;
  readonly method: HttpMethod;
  readonly options?: RequestResultOptions | undefined;
  readonly path: string;
  readonly paymentRequiredOrganizationId?: string | undefined;
  readonly status: number | null;
  readonly statusText: string;
  readonly suppressNetworkNotification?: boolean | undefined;
}

export interface OperationResponseRequestFn {
  (
    path: string,
    method: HttpMethod,
    body: RequestBody | undefined,
    options: RequestResultOptions,
    additionalSuccessStatuses: readonly number[],
    failureOperation: HttpOperation,
  ): Promise<RequestResult<Response>>;
  readonly clearFailure?: (input: { method: HttpMethod; path: string }) => void;
  readonly optionsFor?: (
    options: RequestResultOptions,
    operation: HttpOperation,
    phase?: "dispatch" | "response",
  ) => RequestResultOptions;
  readonly sessionSignal?: () => AbortSignal;
  readonly reportFailure: (
    input: ResponseRequestValidationFailureInput,
  ) => RequestFailure;
}
