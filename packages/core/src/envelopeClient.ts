import type { MessageInitShape } from "@bufbuild/protobuf";
import {
  createEnvelopeServiceClient,
  type EnvelopeServiceClient,
} from "./generated/tearleads/core/v1/envelope_client";
import {
  type WrapContentKeyRequestSchema,
  WrapDekRefusal,
  type WrapDekRequestSchema,
} from "./generated/tearleads/core/v1/envelope_pb";
import { ErrorCode } from "./generated/tearleads/core/v1/rpc_pb";
import { TearleadsCoreError } from "./rpc";
import type { CoreWasmTransport } from "./transport";

const ML_KEM1024_ENCAPSULATION_SEED_BYTES = 32;

function encapsulationSeed(): Uint8Array<ArrayBuffer> {
  return crypto.getRandomValues(
    new Uint8Array(ML_KEM1024_ENCAPSULATION_SEED_BYTES),
  );
}

/**
 * Wraps the generated Sans-I/O `EnvelopeServiceClient` with host CSPRNG
 * defaults and a transport-boundary consistency check:
 * - `wrapDek`: draws 32 random bytes via `crypto.getRandomValues` for every
 *   recipient that carries no explicit test-vector `encapsulationSeed`, and
 *   verifies an accepted wrap returns one entry per recipient.
 * - `wrapContentKey`: draws 32 random bytes the same way unless an explicit
 *   test-vector `encapsulationSeed` is passed.
 *
 * Generated seeds are zeroized when the call returns or throws.
 */
export function createEnvelopeClient(
  transport: CoreWasmTransport,
): EnvelopeServiceClient {
  const raw = createEnvelopeServiceClient(transport);

  return {
    ...raw,
    wrapDek(request?: MessageInitShape<typeof WrapDekRequestSchema>) {
      const generatedSeeds: Uint8Array[] = [];
      try {
        const recipients = (request?.recipients ?? []).map((recipient) => {
          let seed = recipient.encapsulationSeed;
          if (seed === undefined) {
            seed = encapsulationSeed();
            generatedSeeds.push(seed);
          }
          return {
            publicKey: recipient.publicKey ?? new Uint8Array(),
            encapsulationSeed: seed,
          };
        });
        const response = raw.wrapDek({
          dek: request?.dek ?? new Uint8Array(),
          recipients,
        });
        // The core refuses a wrap for no recipients, so an accepted one has
        // at least one entry and exactly one for each.
        if (
          response.refusal === WrapDekRefusal.UNSPECIFIED &&
          (recipients.length === 0 ||
            response.wrapped.length !== recipients.length)
        ) {
          throw new TearleadsCoreError(
            ErrorCode.INTERNAL,
            `key wrap returned ${response.wrapped.length} entries for ${recipients.length} recipients`,
          );
        }
        return response;
      } finally {
        for (const seed of generatedSeeds) seed.fill(0);
      }
    },
    wrapContentKey(
      request?: MessageInitShape<typeof WrapContentKeyRequestSchema>,
    ) {
      if (request?.encapsulationSeed !== undefined) {
        return raw.wrapContentKey(request);
      }
      const seed = encapsulationSeed();
      try {
        return raw.wrapContentKey({ ...request, encapsulationSeed: seed });
      } finally {
        seed.fill(0);
      }
    },
  };
}
