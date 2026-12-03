import {
  type BinaryResponseOperationTransport,
  createBinaryResponseOperationTransport,
} from "./binaryResponseOperationTransport";
import {
  createJsonOperationTransport,
  type JsonOperationTransport,
} from "./operationTransport";
import type { OperationResponseRequestFn } from "./types";

export type OperationTransport = JsonOperationTransport &
  BinaryResponseOperationTransport &
  Pick<OperationResponseRequestFn, "reportFailure">;

export function createOperationTransport(
  responseRequest: OperationResponseRequestFn,
): OperationTransport {
  return {
    reportFailure: responseRequest.reportFailure,
    ...createJsonOperationTransport(responseRequest),
    ...createBinaryResponseOperationTransport(responseRequest),
  };
}
