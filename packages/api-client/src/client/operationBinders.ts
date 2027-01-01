import type { JsonOperation } from "@tearleads/validators/operation";
import type { JsonOperationResponse } from "../operationResponse";
import type { JsonOperationRequestInput } from "../operationTransport";
import type { OperationTransport } from "../operationTransportFactory";
import type { RequestResult, RequestResultOptions } from "../types";

type OpResult<Op extends JsonOperation> = Promise<
  RequestResult<JsonOperationResponse<Op>>
>;

/** Bind a 0-arg JSON operation `(options?) => RequestResult`. */
export function bindZeroArgOp<Op extends JsonOperation>(
  transport: OperationTransport,
  operation: Op,
  input: JsonOperationRequestInput<Op>,
): (options?: RequestResultOptions) => OpResult<Op> {
  return (options = {}) => transport.requestResult(operation, input, options);
}

/** Bind a 1-arg JSON operation `(arg, options?) => RequestResult`. */
export function bindOneArgOp<Arg, Op extends JsonOperation>(
  transport: OperationTransport,
  operation: Op,
  toInput: (arg: Arg) => JsonOperationRequestInput<Op>,
): (arg: Arg, options?: RequestResultOptions) => OpResult<Op> {
  return (arg, options = {}) =>
    transport.requestResult(operation, toInput(arg), options);
}

/** Bind a 1-optional-arg JSON operation `(arg?, options?) => RequestResult`. */
export function bindOptionalArgOp<Arg, Op extends JsonOperation>(
  transport: OperationTransport,
  operation: Op,
  toInput: (arg?: Arg) => JsonOperationRequestInput<Op>,
): (arg?: Arg, options?: RequestResultOptions) => OpResult<Op> {
  return (arg, options = {}) =>
    transport.requestResult(operation, toInput(arg), options);
}

/** Bind a 2-arg JSON operation `(a, b, options?) => RequestResult`. */
export function bindTwoArgOp<A, B, Op extends JsonOperation>(
  transport: OperationTransport,
  operation: Op,
  toInput: (a: A, b: B) => JsonOperationRequestInput<Op>,
): (a: A, b: B, options?: RequestResultOptions) => OpResult<Op> {
  return (a, b, options = {}) =>
    transport.requestResult(operation, toInput(a, b), options);
}

/** Bind a 2-arg JSON operation with an optional second argument. */
export function bindTwoArgOptionalOp<A, B, Op extends JsonOperation>(
  transport: OperationTransport,
  operation: Op,
  toInput: (a: A, b?: B) => JsonOperationRequestInput<Op>,
): (a: A, b?: B, options?: RequestResultOptions) => OpResult<Op> {
  return (a, b, options = {}) =>
    transport.requestResult(operation, toInput(a, b), options);
}
