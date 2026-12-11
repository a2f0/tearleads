import {
  createDocumentProjectorServiceClient,
  createRuntimeViewModelServiceClient,
  createSliceViewModelServiceClient,
  type DocumentProjectorServiceClient,
  ErrorCode,
  type RuntimeViewModelServiceClient,
  type SliceViewModelServiceClient,
  TearleadsCoreError,
} from "@tearleads/core";
import { defaultCoreTransport } from "@tearleads/core/wasm";

let runtimeViewModelClient: RuntimeViewModelServiceClient | null = null;
let documentProjectorClient: DocumentProjectorServiceClient | null = null;
let sliceViewModelClient: SliceViewModelServiceClient | null = null;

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
 * Shared synchronous `DocumentProjectorService` client backed by
 * `tearleads-viewmodels` in `@tearleads/core`.
 */
export function getRustDocumentProjectorClient(): DocumentProjectorServiceClient {
  documentProjectorClient ??=
    createDocumentProjectorServiceClient(defaultCoreTransport);
  return documentProjectorClient;
}

/**
 * Shared synchronous `SliceViewModelService` client backed by
 * `tearleads-viewmodels` in `@tearleads/core`.
 */
export function getRustSliceViewModelClient(): SliceViewModelServiceClient {
  sliceViewModelClient ??=
    createSliceViewModelServiceClient(defaultCoreTransport);
  return sliceViewModelClient;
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
