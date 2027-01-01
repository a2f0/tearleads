import {
  getContainerKekLogOperation,
  type HttpOperation,
  listContainerDocumentLanesOperation,
  listContainerParentLanesOperation,
} from "@tearleads/validators/operation";
import type {
  ListContainerDocumentLanesRequest,
  ListContainerParentLanesRequest,
} from "@tearleads/validators/request";
import type {
  ListContainerDocumentLanesResponse,
  ListContainerParentLanesResponse,
} from "@tearleads/validators/response";
import {
  bindPrototypeMethods,
  dedupedRequest,
  listContainerDocumentLanesRequestKey,
  listContainerParentLanesRequestKey,
} from "../requestInternals";
import {
  containerDocumentLanes,
  containerParentLanes,
} from "../routes/containers/reads";
import type { HttpMethod, RequestResult, RequestResultOptions } from "../types";
import type { ApiClientContext } from "./apiClientContext";
import { laneListingRequest } from "./laneListingRequest";

export interface ContainerKekLogOptions {
  readonly afterKeyEpoch?: number;
  readonly keyringForEpoch?: number;
}

interface LaneRouteAdapter<TRequest, TResponse> {
  readonly isResponseForRequest: (
    request: TRequest,
    value: unknown,
  ) => value is TResponse;
  readonly method: HttpMethod;
  readonly path: string;
  readonly settle: (
    result: RequestResult<TResponse> | null,
    reportErrors: boolean,
    reportError: (message: string) => void,
  ) => TResponse | null;
}

interface LaneListingSpec<TRequest, TResponse> {
  readonly cache: (
    context: ApiClientContext,
  ) => Map<string, Promise<RequestResult<TResponse>>>;
  readonly keyOf: (request: TRequest) => string;
  readonly operation: HttpOperation;
  readonly route: LaneRouteAdapter<TRequest, TResponse>;
}

const PARENT_LANES_SPEC: LaneListingSpec<
  ListContainerParentLanesRequest,
  ListContainerParentLanesResponse
> = {
  cache: (context) => context.containerParentLaneRequestsByKey,
  keyOf: listContainerParentLanesRequestKey,
  operation: listContainerParentLanesOperation,
  route: containerParentLanes,
};

const DOCUMENT_LANES_SPEC: LaneListingSpec<
  ListContainerDocumentLanesRequest,
  ListContainerDocumentLanesResponse
> = {
  cache: (context) => context.containerDocumentLaneRequestsByKey,
  keyOf: listContainerDocumentLanesRequestKey,
  operation: listContainerDocumentLanesOperation,
  route: containerDocumentLanes,
};

/** Container rotation logs and lane listings. */
export class ContainerReadArea {
  constructor(private readonly context: ApiClientContext) {
    bindPrototypeMethods(this, ContainerReadArea.prototype);
  }

  private async listLanes<TRequest, TResponse>(
    spec: LaneListingSpec<TRequest, TResponse>,
    request: TRequest,
    options: Pick<RequestResultOptions, "reportErrors">,
  ): Promise<TResponse | null> {
    const { operation, route } = spec;
    return route.settle(
      await dedupedRequest(spec.cache(this.context), spec.keyOf(request), () =>
        laneListingRequest(this.context, {
          body: JSON.stringify(request),
          method: route.method,
          operation,
          path: route.path,
          reportErrors: false,
          validator: (value): value is TResponse =>
            route.isResponseForRequest(request, value),
        }),
      ),
      options.reportErrors ?? true,
      (message) => this.context.runtime.reportError(message, operation),
    );
  }

  /**
   * The append-only rotation log for one container — the rebuild/repair
   * read path. Never cached: it is fetched exactly when the served keyring
   * failed verification and the ground truth is needed. A historical keyring
   * is O(its epoch) bytes, so at most one ships per request, named by
   * `keyringForEpoch`.
   */
  getContainerKekLog(
    containerId: string,
    options: ContainerKekLogOptions = {},
  ) {
    return this.context.send(getContainerKekLogOperation, {
      params: { containerId },
      query: {
        keyringForEpoch: options.keyringForEpoch,
        afterKeyEpoch: options.afterKeyEpoch,
      },
    });
  }

  /** Batched parent-lane listing; see `containerParentLanes.settle`. */
  listContainerParentLanes(
    input: ListContainerParentLanesRequest,
    options: Pick<RequestResultOptions, "reportErrors"> = {},
  ): Promise<ListContainerParentLanesResponse | null> {
    return this.listLanes(PARENT_LANES_SPEC, input, options);
  }

  /** Batched document listing; see `containerDocumentLanes.settle`. */
  listContainerDocumentLanes(
    input: ListContainerDocumentLanesRequest,
    options: Pick<RequestResultOptions, "reportErrors"> = {},
  ): Promise<ListContainerDocumentLanesResponse | null> {
    return this.listLanes(DOCUMENT_LANES_SPEC, input, options);
  }
}
