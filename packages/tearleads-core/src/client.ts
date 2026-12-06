import { create, fromBinary, toBinary } from "@bufbuild/protobuf";
import {
  CanonicalEnvelopeHashRequestSchema,
  type CoreRequest,
  CoreRequestSchema,
  type CoreResponse,
  CoreResponseSchema,
  ErrorCode,
  MlDsa87KeygenRequestSchema,
  MlDsa87SignRequestSchema,
  MlDsa87VerifyBatchRequestSchema,
  MlDsa87VerifyRequestSchema,
  MlKem1024DecapsulateRequestSchema,
  MlKem1024EncapsulateRequestSchema,
  MlKem1024KeygenRequestSchema,
  MlKem1024ValidatePublicKeyRequestSchema,
  PingRequestSchema,
  Sha256RequestSchema,
} from "./generated/tearleads/core/v1/core_pb";
import type { CoreWasmTransport } from "./transport";

export class TearleadsCoreError extends Error {
  readonly code: ErrorCode;

  constructor(code: ErrorCode, message: string) {
    super(message);
    this.name = "TearleadsCoreError";
    this.code = code;
  }
}

export interface DigestResult {
  readonly digest: Uint8Array;
  readonly hex: string;
}

export interface PingResult {
  readonly message: string;
  readonly coreVersion: string;
}

export interface KeyPairBytes {
  readonly publicKey: Uint8Array;
  readonly secretKey: Uint8Array;
}

export interface MlDsa87SignOptions {
  /**
   * Explicit 32-byte hedge randomness. When omitted and `deterministic` is not
   * `true`, 32 random bytes are generated via `crypto.getRandomValues`.
   */
  readonly randomness?: Uint8Array | undefined;
  /** Opt in to deterministic FIPS 204 signing (`rnd = 0^32`). */
  readonly deterministic?: boolean | undefined;
  /** Optional FIPS 204 context bytes (max 255 bytes). */
  readonly context?: Uint8Array | undefined;
}

export interface MlDsa87VerifyItem {
  readonly signature: Uint8Array;
  readonly message: Uint8Array;
  readonly publicKey: Uint8Array;
  readonly context?: Uint8Array | undefined;
}

export interface MlDsa87VerifyBatchResult {
  readonly allValid: boolean;
  readonly results: readonly boolean[];
}

export interface MlKem1024EncapsulateResult {
  readonly ciphertext: Uint8Array;
  readonly sharedSecret: Uint8Array;
}

const EMPTY_BYTES = new Uint8Array(0);

/**
 * Typed TypeScript client over the Protobuf-encoded WASM core boundary.
 */
export class TearleadsCoreClient {
  readonly #transport: CoreWasmTransport;

  constructor(transport: CoreWasmTransport) {
    this.#transport = transport;
  }

  version(): string {
    return this.#transport.coreVersion();
  }

  ping(message: string): PingResult {
    const response = this.#call(
      create(CoreRequestSchema, {
        payload: {
          case: "ping",
          value: create(PingRequestSchema, { message }),
        },
      }),
    );

    if (response.payload.case !== "ping") {
      throw unexpectedPayloadError(response);
    }

    return {
      message: response.payload.value.message,
      coreVersion: response.payload.value.coreVersion,
    };
  }

  sha256(data: Uint8Array): DigestResult {
    const response = this.#call(
      create(CoreRequestSchema, {
        payload: {
          case: "sha256",
          value: create(Sha256RequestSchema, { data }),
        },
      }),
    );

    if (response.payload.case !== "sha256") {
      throw unexpectedPayloadError(response);
    }

    return {
      digest: response.payload.value.digest,
      hex: response.payload.value.hex,
    };
  }

  canonicalEnvelopeHash(
    domain: string,
    version: number,
    payload: Uint8Array,
  ): DigestResult {
    const response = this.#call(
      create(CoreRequestSchema, {
        payload: {
          case: "canonicalEnvelopeHash",
          value: create(CanonicalEnvelopeHashRequestSchema, {
            domain,
            version,
            payload,
          }),
        },
      }),
    );

    if (response.payload.case !== "canonicalEnvelopeHash") {
      throw unexpectedPayloadError(response);
    }

    return {
      digest: response.payload.value.digest,
      hex: response.payload.value.hex,
    };
  }

  mlDsa87Keygen(seed: Uint8Array): KeyPairBytes {
    const response = this.#call(
      create(CoreRequestSchema, {
        payload: {
          case: "mlDsa87Keygen",
          value: create(MlDsa87KeygenRequestSchema, { seed }),
        },
      }),
    );

    if (response.payload.case !== "mlDsa87Keygen") {
      throw unexpectedPayloadError(response);
    }

    return {
      publicKey: response.payload.value.publicKey,
      secretKey: response.payload.value.secretKey,
    };
  }

  mlDsa87Sign(
    message: Uint8Array,
    secretKey: Uint8Array,
    options?: MlDsa87SignOptions,
  ): Uint8Array {
    const deterministic = options?.deterministic === true;
    let randomness: Uint8Array;
    if (deterministic) {
      if (options?.randomness !== undefined && options.randomness.length > 0) {
        throw new TearleadsCoreError(
          ErrorCode.INVALID_ARGUMENT,
          "ML-DSA-87 deterministic signing must not include randomness",
        );
      }
      randomness = EMPTY_BYTES;
    } else if (options?.randomness !== undefined) {
      randomness = options.randomness;
    } else {
      randomness = crypto.getRandomValues(new Uint8Array(32));
    }

    const response = this.#call(
      create(CoreRequestSchema, {
        payload: {
          case: "mlDsa87Sign",
          value: create(MlDsa87SignRequestSchema, {
            message,
            secretKey,
            randomness,
            context: options?.context ?? EMPTY_BYTES,
            deterministic,
          }),
        },
      }),
    );

    if (response.payload.case !== "mlDsa87Sign") {
      throw unexpectedPayloadError(response);
    }

    return response.payload.value.signature;
  }

  mlDsa87Verify(
    signature: Uint8Array,
    message: Uint8Array,
    publicKey: Uint8Array,
    context: Uint8Array = EMPTY_BYTES,
  ): boolean {
    const response = this.#call(
      create(CoreRequestSchema, {
        payload: {
          case: "mlDsa87Verify",
          value: create(MlDsa87VerifyRequestSchema, {
            signature,
            message,
            publicKey,
            context,
          }),
        },
      }),
    );

    if (response.payload.case !== "mlDsa87Verify") {
      throw unexpectedPayloadError(response);
    }

    return response.payload.value.valid;
  }

  mlDsa87VerifyBatch(
    items: readonly MlDsa87VerifyItem[],
  ): MlDsa87VerifyBatchResult {
    const response = this.#call(
      create(CoreRequestSchema, {
        payload: {
          case: "mlDsa87VerifyBatch",
          value: create(MlDsa87VerifyBatchRequestSchema, {
            items: items.map((item) =>
              create(MlDsa87VerifyRequestSchema, {
                signature: item.signature,
                message: item.message,
                publicKey: item.publicKey,
                context: item.context ?? EMPTY_BYTES,
              }),
            ),
          }),
        },
      }),
    );

    if (response.payload.case !== "mlDsa87VerifyBatch") {
      throw unexpectedPayloadError(response);
    }

    const results = response.payload.value.results;
    if (results.length !== items.length) {
      throw new TearleadsCoreError(
        ErrorCode.INTERNAL,
        `batch verification returned ${results.length} results for ${items.length} items`,
      );
    }

    const expectedAllValid = results.every(Boolean);
    if (response.payload.value.allValid !== expectedAllValid) {
      throw new TearleadsCoreError(
        ErrorCode.INTERNAL,
        "batch verification allValid flag disagreed with per-item results",
      );
    }

    return {
      allValid: response.payload.value.allValid,
      results,
    };
  }

  mlKem1024Keygen(seed: Uint8Array): KeyPairBytes {
    const response = this.#call(
      create(CoreRequestSchema, {
        payload: {
          case: "mlKem1024Keygen",
          value: create(MlKem1024KeygenRequestSchema, { seed }),
        },
      }),
    );

    if (response.payload.case !== "mlKem1024Keygen") {
      throw unexpectedPayloadError(response);
    }

    return {
      publicKey: response.payload.value.publicKey,
      secretKey: response.payload.value.secretKey,
    };
  }

  /**
   * Encapsulates a fresh 32-byte shared secret for `publicKey`.
   *
   * `seed` is optional and intended only for deterministic test vectors; leave
   * it omitted in production so fresh randomness is generated per call.
   */
  mlKem1024Encapsulate(
    publicKey: Uint8Array,
    seed?: Uint8Array,
  ): MlKem1024EncapsulateResult {
    const resolvedSeed = seed ?? crypto.getRandomValues(new Uint8Array(32));
    const response = this.#call(
      create(CoreRequestSchema, {
        payload: {
          case: "mlKem1024Encapsulate",
          value: create(MlKem1024EncapsulateRequestSchema, {
            publicKey,
            seed: resolvedSeed,
          }),
        },
      }),
    );

    if (response.payload.case !== "mlKem1024Encapsulate") {
      throw unexpectedPayloadError(response);
    }

    return {
      ciphertext: response.payload.value.ciphertext,
      sharedSecret: response.payload.value.sharedSecret,
    };
  }

  mlKem1024Decapsulate(
    ciphertext: Uint8Array,
    secretKey: Uint8Array,
  ): Uint8Array {
    const response = this.#call(
      create(CoreRequestSchema, {
        payload: {
          case: "mlKem1024Decapsulate",
          value: create(MlKem1024DecapsulateRequestSchema, {
            ciphertext,
            secretKey,
          }),
        },
      }),
    );

    if (response.payload.case !== "mlKem1024Decapsulate") {
      throw unexpectedPayloadError(response);
    }

    return response.payload.value.sharedSecret;
  }

  mlKem1024IsValidPublicKey(publicKey: Uint8Array): boolean {
    const response = this.#call(
      create(CoreRequestSchema, {
        payload: {
          case: "mlKem1024ValidatePublicKey",
          value: create(MlKem1024ValidatePublicKeyRequestSchema, { publicKey }),
        },
      }),
    );

    if (response.payload.case !== "mlKem1024ValidatePublicKey") {
      throw unexpectedPayloadError(response);
    }

    return response.payload.value.valid;
  }

  #call(request: CoreRequest): CoreResponse {
    const requestBytes = toBinary(CoreRequestSchema, request);
    const responseBytes = this.#transport.dispatch(requestBytes);
    const response = fromBinary(CoreResponseSchema, responseBytes);

    if (response.payload.case === "error") {
      throw new TearleadsCoreError(
        response.payload.value.code,
        response.payload.value.message,
      );
    }

    return response;
  }
}

function unexpectedPayloadError(response: CoreResponse): TearleadsCoreError {
  return new TearleadsCoreError(
    ErrorCode.INTERNAL,
    `unexpected response payload: ${response.payload.case ?? "empty"}`,
  );
}
