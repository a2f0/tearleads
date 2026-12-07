import type { MessageInitShape } from "@bufbuild/protobuf";
import {
  createPqcServiceClient,
  type PqcServiceClient,
} from "./generated/tearleads/core/v1/pqc_client";
import type {
  MlDsa87SignRequestSchema,
  MlDsa87VerifyBatchRequestSchema,
  MlKem1024EncapsulateRequestSchema,
} from "./generated/tearleads/core/v1/pqc_pb";
import { ErrorCode } from "./generated/tearleads/core/v1/rpc_pb";
import { TearleadsCoreError } from "./rpc";
import type { CoreWasmTransport } from "./transport";

/**
 * Wraps the generated Sans-I/O `PqcServiceClient` with host CSPRNG defaults
 * and transport-boundary batch consistency checks:
 * - `mlDsa87Sign`: generates 32 random bytes via `crypto.getRandomValues` by
 *   default unless `deterministic: true` or explicit `randomness` is passed.
 * - `mlKem1024Encapsulate`: generates 32 random bytes via
 *   `crypto.getRandomValues` unless an explicit test-vector `seed` is passed.
 * - `mlDsa87VerifyBatch`: verifies `results.length === items.length` and
 *   `allValid === results.every(Boolean)` before returning.
 */
export function createPqcClient(
  transport: CoreWasmTransport,
): PqcServiceClient {
  const raw = createPqcServiceClient(transport);

  return {
    ...raw,
    mlDsa87Sign(request?: MessageInitShape<typeof MlDsa87SignRequestSchema>) {
      const deterministic = request?.deterministic === true;
      const generatedRandomness =
        deterministic || request?.randomness !== undefined
          ? undefined
          : crypto.getRandomValues(new Uint8Array(32));
      const randomness = generatedRandomness ?? request?.randomness;
      try {
        return raw.mlDsa87Sign({
          ...request,
          ...(randomness === undefined ? {} : { randomness }),
        });
      } finally {
        generatedRandomness?.fill(0);
      }
    },
    mlDsa87VerifyBatch(
      request?: MessageInitShape<typeof MlDsa87VerifyBatchRequestSchema>,
    ) {
      const expectedCount = request?.items?.length ?? 0;
      const response = raw.mlDsa87VerifyBatch(request);
      if (response.results.length !== expectedCount) {
        throw new TearleadsCoreError(
          ErrorCode.INTERNAL,
          `batch verification returned ${response.results.length} results for ${expectedCount} items`,
        );
      }
      if (response.allValid !== response.results.every(Boolean)) {
        throw new TearleadsCoreError(
          ErrorCode.INTERNAL,
          "batch verification allValid flag disagreed with per-item results",
        );
      }
      return response;
    },
    mlKem1024Encapsulate(
      request?: MessageInitShape<typeof MlKem1024EncapsulateRequestSchema>,
    ) {
      let generatedSeed: Uint8Array | undefined;
      let seed: Uint8Array;
      if (request?.seed !== undefined) {
        seed = request.seed;
      } else {
        generatedSeed = crypto.getRandomValues(new Uint8Array(32));
        seed = generatedSeed;
      }
      try {
        return raw.mlKem1024Encapsulate({
          ...request,
          seed,
        });
      } finally {
        generatedSeed?.fill(0);
      }
    },
  };
}
