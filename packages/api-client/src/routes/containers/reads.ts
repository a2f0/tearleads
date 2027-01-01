import {
  getContainerKekLogOperation,
  type HttpOperation,
  isGetContainerKekLogOperationResponse,
  isListContainerDocumentLanesOperationResponse,
  isListContainerParentLanesOperationResponse,
  listContainerDocumentLanesOperation,
  listContainerParentLanesOperation,
  operationRequestPath,
  operationRequestPathWithQuery,
} from "@tearleads/validators/operation";
import type {
  ListContainerDocumentLanesRequest,
  ListContainerParentLanesRequest,
} from "@tearleads/validators/request";
import {
  CONTAINER_NOT_FOUND_ERROR_CODE,
  type ListContainerDocumentLanesResponse,
  type ListContainerParentLanesResponse,
} from "@tearleads/validators/response";
import type { RequestResult } from "../../types";

export interface ContainerKekLogOptions {
  readonly afterKeyEpoch?: number;
  readonly keyringForEpoch?: number;
}

export const containerKekLog = {
  isResponse: isGetContainerKekLogOperationResponse,
  method: getContainerKekLogOperation.method,
  path: (containerId: string, options: ContainerKekLogOptions = {}) =>
    operationRequestPathWithQuery(
      getContainerKekLogOperation,
      { containerId },
      {
        keyringForEpoch: options.keyringForEpoch,
        afterKeyEpoch: options.afterKeyEpoch,
      },
    ),
} as const;

type LaneResultEntry = {
  readonly laneId: string;
  readonly failure?: {
    readonly code?: string | undefined;
    readonly error: string;
    readonly status: number;
  };
};

function resultsMatchRequestedLanes<
  TRequested extends { readonly laneId: string },
  TResult extends LaneResultEntry,
>(
  lanes: readonly TRequested[],
  results: readonly TResult[],
  matchesLaneResult: (requested: TRequested, result: TResult) => boolean,
): boolean {
  if (results.length !== lanes.length) return false;
  const requestedById = new Map(lanes.map((lane) => [lane.laneId, lane]));
  return results.every((result) => {
    const requested = requestedById.get(result.laneId);
    return requested !== undefined && matchesLaneResult(requested, result);
  });
}

function isNonAbsenceLaneFailure(
  lane: LaneResultEntry,
): lane is LaneResultEntry & {
  readonly failure: NonNullable<LaneResultEntry["failure"]>;
} {
  return (
    "failure" in lane &&
    lane.failure !== undefined &&
    !(
      lane.failure.status === 404 &&
      lane.failure.code === CONTAINER_NOT_FOUND_ERROR_CODE
    )
  );
}

/**
 * Identical concurrent batches share one silent fetch; each caller then
 * applies its own reporting policy. A lane rejected for anything but a
 * positive absence proof (exact 404 + `container_not_found`) is reported
 * like the failed request it replaces.
 */
function createContainerLaneRoute<
  TRequested extends { readonly laneId: string },
  TRequest extends { readonly lanes: readonly TRequested[] },
  TResult extends LaneResultEntry,
  TResponse extends { readonly results: readonly TResult[] },
  TOperation extends Pick<HttpOperation, "id" | "method" | "params" | "path">,
>(input: {
  readonly isOperationResponse: (value: unknown) => value is TResponse;
  readonly matchesLaneResult: (
    requested: TRequested,
    result: TResult,
  ) => boolean;
  readonly operation: TOperation;
  readonly path: string;
}) {
  const { isOperationResponse, matchesLaneResult, operation, path } = input;
  return {
    isResponseForRequest: (
      request: TRequest,
      value: unknown,
    ): value is TResponse =>
      isOperationResponse(value) &&
      resultsMatchRequestedLanes(
        request.lanes,
        value.results,
        matchesLaneResult,
      ),
    method: operation.method,
    path,
    settle: (
      result: RequestResult<TResponse> | null,
      reportErrors: boolean,
      reportError: (message: string) => void,
    ): TResponse | null => {
      if (result?.ok !== true) {
        if (reportErrors) result?.report();
        return null;
      }
      if (reportErrors) {
        for (const lane of result.data.results) {
          if (isNonAbsenceLaneFailure(lane)) {
            reportError(
              `${operation.method} ${operation.path}: ${lane.failure.status} ${lane.failure.error}`,
            );
          }
        }
      }
      return result.data;
    },
  } as const;
}

/**
 * Every listed lane answers in the shape its request asked for: a
 * `headsOnly` lane's page carries heads and no summaries, and any other
 * lane's page carries no heads. One lane in the wrong shape refuses the
 * whole response, as one unexpected lane id does: the listing fails, and
 * every lane the request carried is unavailable to its caller.
 */
export const containerDocumentLanes = createContainerLaneRoute<
  ListContainerDocumentLanesRequest["lanes"][number],
  ListContainerDocumentLanesRequest,
  ListContainerDocumentLanesResponse["results"][number],
  ListContainerDocumentLanesResponse,
  typeof listContainerDocumentLanesOperation
>({
  isOperationResponse: isListContainerDocumentLanesOperationResponse,
  matchesLaneResult: (requested, result) => {
    if ("failure" in result) return true;
    const { heads, items } = result.page;
    return requested.headsOnly
      ? heads !== undefined && items.length === 0
      : heads === undefined;
  },
  operation: listContainerDocumentLanesOperation,
  path: operationRequestPath(listContainerDocumentLanesOperation, {}),
});

export const containerParentLanes = createContainerLaneRoute<
  ListContainerParentLanesRequest["lanes"][number],
  ListContainerParentLanesRequest,
  ListContainerParentLanesResponse["results"][number],
  ListContainerParentLanesResponse,
  typeof listContainerParentLanesOperation
>({
  isOperationResponse: isListContainerParentLanesOperationResponse,
  matchesLaneResult: (requested, result) =>
    "failure" in result ||
    (requested.idsOnly ? "idsPage" in result : "page" in result),
  operation: listContainerParentLanesOperation,
  path: operationRequestPath(listContainerParentLanesOperation, {}),
});
