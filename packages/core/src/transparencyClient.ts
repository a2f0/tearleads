import {
  createTransparencyServiceClient,
  type TransparencyServiceClient,
} from "./generated/tearleads/core/v1/transparency_client";
import type { CoreWasmTransport } from "./transport";

const ML_DSA87_HEDGE_RANDOMNESS_BYTES = 32;

function withHedgeRandomness<
  TRequest extends {
    readonly deterministic?: boolean;
    readonly randomness?: Uint8Array;
  },
  TResult,
>(
  request: TRequest | undefined,
  invoke: (request: TRequest) => TResult,
): TResult {
  const deterministic = request?.deterministic === true;
  const generatedRandomness =
    deterministic || request?.randomness !== undefined
      ? undefined
      : crypto.getRandomValues(new Uint8Array(ML_DSA87_HEDGE_RANDOMNESS_BYTES));
  const randomness = generatedRandomness ?? request?.randomness;
  try {
    return invoke({
      ...(request as TRequest),
      ...(randomness === undefined ? {} : { randomness }),
    });
  } finally {
    generatedRandomness?.fill(0);
  }
}

/**
 * Wraps the generated Sans-I/O `TransparencyServiceClient` with host CSPRNG
 * hedged-signing randomness defaults (wiped immediately in `finally`) for
 * `signRootIdentityPop` and `signTransparencyCheckpoint`.
 */
export function createTransparencyClient(
  transport: CoreWasmTransport,
): TransparencyServiceClient {
  const raw = createTransparencyServiceClient(transport);
  return {
    ...raw,
    signRootIdentityPop: (request) =>
      withHedgeRandomness(request, raw.signRootIdentityPop),
    signTransparencyCheckpoint: (request) =>
      withHedgeRandomness(request, raw.signTransparencyCheckpoint),
  };
}
