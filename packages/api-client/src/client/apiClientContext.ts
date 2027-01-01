import { operationRequestPathForInput } from "@tearleads/validators/operation";
import type {
  ContainerWriterProjectionResponse,
  DocumentWriterProjectionResponse,
  ListContainerDocumentLanesResponse,
  ListContainerParentLanesResponse,
  ListDocumentAttachmentsResponse,
  UserIdentityResponse,
} from "@tearleads/validators/response";
import { BoundedCache } from "../ApiCache";
import type { ApiRequestInstrumentation } from "../apiRequestMetrics";
import { ApiRequestRuntime } from "../apiRequestRuntime";
import {
  type OkJsonOperation,
  type OkResponse,
  okResponseGuard,
} from "../operationResponse";
import type {
  HeaderlessOperationInput,
  OperationBodyArguments,
} from "../operationTransport";
import {
  createOperationTransport,
  type OperationTransport,
} from "../operationTransportFactory";
import { bindPrototypeMethods, normalizeApiBaseUrl } from "../requestInternals";
import { sessionAuthOrigin } from "../sessionRenewal";
import type { SharedRequestScope } from "../sharedRequestScope";
import type {
  OperationRequestFn,
  OperationRequestResultFn,
  RequestResult,
  RequestResultOptions,
} from "../types";
import {
  CitingProjectionCache,
  evictWriterProjectionsCiting,
} from "../writerProjectionCitations";

// A joinable in-flight writer-projection result fetch, pinned to the value
// slot and per-key invalidation stamp it started against. A caller may join
// it only while both are unchanged and the fetch is still current for some
// caller — see writerProjectionResult.
export interface InFlightWriterProjectionResult<T> {
  readonly callers: SharedRequestScope;
  readonly invalidationStamp: number;
  readonly resultPromise: Promise<RequestResult<T>>;
  readonly slot: Promise<T | null> | undefined;
}

function requestArguments<Operation extends OkJsonOperation>(
  operation: Operation,
  path: string,
  body: unknown,
  options: RequestResultOptions | undefined,
) {
  return [
    path,
    okResponseGuard(operation),
    operation.method,
    body === undefined ? undefined : JSON.stringify(body),
    options,
    operation,
  ] as const;
}

function inputArguments<Operation extends OkJsonOperation>(
  operation: Operation,
  input: HeaderlessOperationInput<Operation>,
  options: RequestResultOptions | undefined,
) {
  return requestArguments(
    operation,
    operationRequestPathForInput(operation, input.params, input.query),
    input.body,
    options,
  );
}

/**
 * The request plumbing and response caches every client area shares: one
 * runtime and transport, the citing projection request functions, and every
 * cache an auth change or a mutation invalidates.
 */
export class ApiClientContext {
  readonly authOrigin: () => string;
  readonly runtime: ApiRequestRuntime;
  readonly transport: OperationTransport;
  readonly request: OperationRequestFn;
  readonly requestResult: OperationRequestResultFn;
  readonly containerDocumentLaneRequestsByKey = new Map<
    string,
    Promise<RequestResult<ListContainerDocumentLanesResponse>>
  >();
  readonly containerParentLaneRequestsByKey = new Map<
    string,
    Promise<RequestResult<ListContainerParentLanesResponse>>
  >();
  readonly containerWriterProjectionRequestsByContainerId =
    new CitingProjectionCache<ContainerWriterProjectionResponse>();
  readonly documentWriterProjectionRequestsByDocumentId =
    new CitingProjectionCache<DocumentWriterProjectionResponse>();
  readonly containerWriterProjectionResultsInFlightByContainerId = new Map<
    string,
    InFlightWriterProjectionResult<ContainerWriterProjectionResponse>
  >();
  readonly documentWriterProjectionResultsInFlightByDocumentId = new Map<
    string,
    InFlightWriterProjectionResult<DocumentWriterProjectionResponse>
  >();
  readonly documentAttachmentListRequestsByDocumentId = new BoundedCache<
    Promise<ListDocumentAttachmentsResponse | null>
  >();
  readonly userIdentityRequestsByUserId = new BoundedCache<
    Promise<UserIdentityResponse | null>
  >();

  readonly streamingDownloads: boolean;
  readonly requestPolicy: ApiRequestInstrumentation | undefined;
  constructor(
    baseUrl?: string | null,
    instrumentation?: ApiRequestInstrumentation,
  ) {
    if (
      instrumentation?.verificationDeadline &&
      !instrumentation.streamingDownloads
    )
      throw new Error(
        "A verification deadline requires a streaming HTTP transport.",
      );
    const sessionPolicy = instrumentation;
    if (instrumentation?.verificationDeadline && instrumentation.requestSignal)
      instrumentation = {
        ...instrumentation,
        verificationDeadline: AbortSignal.any([
          instrumentation.verificationDeadline,
          instrumentation.requestSignal,
        ]),
      };
    this.requestPolicy = instrumentation;
    this.streamingDownloads = instrumentation?.streamingDownloads === true;
    bindPrototypeMethods(this, ApiClientContext.prototype);
    const normalizedBaseUrl = normalizeApiBaseUrl(baseUrl);
    this.authOrigin = () => sessionAuthOrigin(normalizedBaseUrl);
    this.runtime = new ApiRequestRuntime(baseUrl, sessionPolicy);
    this.request = this.runtime.request;
    this.requestResult = this.runtime.requestResult;
    this.transport = createOperationTransport(this.runtime.responseRequest);
  }

  /** Runs one operation; a defined `body` is sent as JSON. */
  send<Operation extends OkJsonOperation>(
    operation: Operation,
    input: HeaderlessOperationInput<Operation>,
    options?: RequestResultOptions,
  ): Promise<OkResponse<Operation> | null> {
    return this.request(...inputArguments(operation, input, options));
  }

  /** Status-bearing {@link send}. */
  sendResult<Operation extends OkJsonOperation>(
    operation: Operation,
    input: HeaderlessOperationInput<Operation>,
    options?: RequestResultOptions,
  ): Promise<RequestResult<OkResponse<Operation>>> {
    return this.requestResult(...inputArguments(operation, input, options));
  }

  /** {@link send} to a path the caller built itself. */
  sendTo<Operation extends OkJsonOperation>(
    operation: Operation,
    path: string,
    options: RequestResultOptions | undefined,
    ...sent: OperationBodyArguments<Operation>
  ): Promise<OkResponse<Operation> | null> {
    const [body]: readonly unknown[] = sent;
    return this.request(...requestArguments(operation, path, body, options));
  }

  /** Status-bearing {@link sendTo}. */
  sendResultTo<Operation extends OkJsonOperation>(
    operation: Operation,
    path: string,
    options: RequestResultOptions,
    ...sent: OperationBodyArguments<Operation>
  ): Promise<RequestResult<OkResponse<Operation>>> {
    const [body]: readonly unknown[] = sent;
    return this.requestResult(
      ...requestArguments(operation, path, body, options),
    );
  }

  clearAuthScopedCaches(): void {
    this.containerDocumentLaneRequestsByKey.clear();
    this.containerParentLaneRequestsByKey.clear();
    this.documentAttachmentListRequestsByDocumentId.clear();
    this.containerWriterProjectionRequestsByContainerId.clear();
    this.documentWriterProjectionRequestsByDocumentId.clear();
    this.containerWriterProjectionResultsInFlightByContainerId.clear();
    this.documentWriterProjectionResultsInFlightByDocumentId.clear();
    this.userIdentityRequestsByUserId.clear();
  }

  clearWriterProjectionCaches(): void {
    this.documentAttachmentListRequestsByDocumentId.clear();
    this.containerWriterProjectionRequestsByContainerId.clear();
    this.documentWriterProjectionRequestsByDocumentId.clear();
    this.containerWriterProjectionResultsInFlightByContainerId.clear();
    this.documentWriterProjectionResultsInFlightByDocumentId.clear();
  }

  /** After a peer changed these containers' manifests; see the helper. */
  evictWriterProjectionsCiting(containerIds: readonly string[]): void {
    evictWriterProjectionsCiting(new Set(containerIds), {
      attachmentLists: this.documentAttachmentListRequestsByDocumentId,
      containers: {
        cache: this.containerWriterProjectionRequestsByContainerId,
        inFlight: this.containerWriterProjectionResultsInFlightByContainerId,
      },
      documents: {
        cache: this.documentWriterProjectionRequestsByDocumentId,
        inFlight: this.documentWriterProjectionResultsInFlightByDocumentId,
      },
    });
  }

  /**
   * Evict a document's projection and attachment envelopes together: link/unlink
   * changes both. A stale attachment list would regenerate an already committed
   * destination wrap during a move. Unrelated documents keep their caches.
   */
  evictDocumentWriterProjection(documentId: string): void {
    this.documentAttachmentListRequestsByDocumentId.delete(documentId);
    this.documentWriterProjectionRequestsByDocumentId.delete(documentId);
    this.documentWriterProjectionResultsInFlightByDocumentId.delete(documentId);
  }

  /**
   * Container counterpart of {@link evictDocumentWriterProjection}: evict a
   * single container's cached writer projection. A stale-projection create
   * retry only implicates the container it is creating under, so it evicts just
   * that entry rather than clearing the whole projection cache.
   */
  evictContainerWriterProjection(containerId: string): void {
    this.containerWriterProjectionRequestsByContainerId.delete(containerId);
    this.containerWriterProjectionResultsInFlightByContainerId.delete(
      containerId,
    );
  }
}
