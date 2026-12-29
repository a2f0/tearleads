import {
  createTransparencyServiceClient,
  type TransparencyServiceClient,
} from "./generated/tearleads/core/v1/transparency_client";
import { withMlDsa87HedgeRandomness } from "./mlDsa87Hedge";
import type { CoreWasmTransport } from "./transport";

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
    signRootIdentityPop(request) {
      return withMlDsa87HedgeRandomness(request, (randomness) =>
        raw.signRootIdentityPop({
          ...request,
          ...(randomness === undefined ? {} : { randomness }),
        }),
      );
    },
    signTransparencyCheckpoint(request) {
      return withMlDsa87HedgeRandomness(request, (randomness) =>
        raw.signTransparencyCheckpoint({
          ...request,
          ...(randomness === undefined ? {} : { randomness }),
        }),
      );
    },
  };
}
