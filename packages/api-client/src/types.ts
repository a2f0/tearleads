import type {
  HttpOperation,
  HttpOperationMethod,
} from "@tearleads/validators/operation";
import type {
  DocumentPeerFrontier,
  ReferencedPrincipalStateResponse,
} from "@tearleads/validators/response";
import type { boundedMetadata, MetadataLimit } from "./boundedMetadataResponse";
import type { ApiNetworkError } from "./networkFailure";
import type {
  ResourceRequestActivity,
  resourceRequestActivity,
} from "./resourceRequestActivity";

export type HttpMethod = HttpOperationMethod;
export type RequestBody = BodyInit;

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
   * With `container_descendant_rekeys_required`, the full owed set, parent-first;
   * with `container_descendant_rekeys_inaccessible`, its unwritable subset.
   * A hint, never authority; verify each container before signing for it.
   */
  readonly requiredContainerIds?: readonly string[] | undefined;
  /**
   * With `carried_rekey_stage_incomplete`: parent-first expected container ids
   * not yet uploaded to the stage.
   */
  readonly missingContainerIds?: readonly string[] | undefined;
  /**
   * With `carried_rekey_stage_stale`: parent-first staged container ids
   * invalidated by concurrent head, policy, device, or parent re-sign changes.
   */
  readonly staleContainerIds?: readonly string[] | undefined;
  /**
   * With `sole_admin_shared_organization`: the shared organizations where the
   * caller is the sole remaining administrator while other members or active
   * billing remain.
   */
  readonly blockingOrganizationIds?: readonly string[] | undefined;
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

/** A status-bearing result collapsed to the plain methods' data-or-null. */
export const dataOrNull = <T>(result: RequestResult<T>): T | null =>
  result.ok ? result.data : null;

/** What a failure's body can carry to help its caller recover. */
export const requestFailureHintFields = [
  "blockingOrganizationIds",
  "missingContainerIds",
  "peerFrontiers",
  "requiredContainerIds",
  "staleContainerIds",
  "stalePrincipalHeads",
  "systemSlotTaken",
] as const;

export type RequestFailureHints = Pick<
  RequestFailure,
  (typeof requestFailureHintFields)[number]
>;

export interface ResponseRequestValidationFailureInput {
  readonly code?: string | undefined;
  readonly hints?: RequestFailureHints | undefined;
  readonly kind: RequestFailureKind;
  readonly message: string;
  readonly method: HttpMethod;
  /** Operation template (`method` + template `path`, never concrete IDs) for metrics. */
  readonly operation: Pick<HttpOperation, "method" | "path">;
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
