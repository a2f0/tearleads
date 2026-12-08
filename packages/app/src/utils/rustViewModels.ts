import {
  createRuntimeViewModelServiceClient,
  ErrorCode,
  type RuntimeViewModelServiceClient,
  TearleadsCoreError,
} from "@tearleads/core";
import { defaultCoreTransport } from "@tearleads/core/wasm";

let runtimeViewModelClient: RuntimeViewModelServiceClient | null = null;

const INVALID_ARGUMENT_PREFIX = "invalid argument: ";

/**
 * Shared synchronous `RuntimeViewModelService` client backed by
 * `tearleads-viewmodels` in `@tearleads/core`.
 */
export function getRustRuntimeViewModelClient(): RuntimeViewModelServiceClient {
  runtimeViewModelClient ??=
    createRuntimeViewModelServiceClient(defaultCoreTransport);
  return runtimeViewModelClient;
}

/**
 * Unwraps a `ViewModelError::InvalidArgument` RPC failure into a plain `Error`
 * carrying the domain message.
 */
export function unwrapRustViewModelInvalidArgument<T>(fn: () => T): T {
  try {
    return fn();
  } catch (error) {
    if (
      error instanceof TearleadsCoreError &&
      error.code === ErrorCode.INVALID_ARGUMENT
    ) {
      const message = error.message.startsWith(INVALID_ARGUMENT_PREFIX)
        ? error.message.slice(INVALID_ARGUMENT_PREFIX.length)
        : error.message;
      throw new Error(message, { cause: error });
    }
    throw error;
  }
}
