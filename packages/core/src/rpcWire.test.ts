import { describe, expect, test } from "bun:test";
import { create, fromBinary, toBinary } from "@bufbuild/protobuf";
import { ClassifyDatabaseErrorChainResponseSchema } from "./generated/tearleads/client/v1/persistence_pb";
import { CanonicalizeJsonResponseSchema } from "./generated/tearleads/core/v1/canonical_pb";
import { PingResponseSchema } from "./generated/tearleads/core/v1/core_pb";
import {
  AesGcmSealResponseSchema,
  WrapDekResponseSchema,
} from "./generated/tearleads/core/v1/envelope_pb";
import { Sha256ResponseSchema } from "./generated/tearleads/core/v1/hash_pb";
import {
  MlDsa87KeygenResponseSchema,
  MlDsa87VerifyResponseSchema,
} from "./generated/tearleads/core/v1/pqc_pb";
import {
  ErrorCode,
  RpcRequestSchema,
  RpcResponseSchema,
} from "./generated/tearleads/core/v1/rpc_pb";
import { PlanOrderPlacementResponseSchema } from "./generated/tearleads/viewmodels/v1/documents_pb";
import { callCoreRpc, TearleadsCoreError } from "./rpc";
import {
  encodePayloadResponse,
  replayTransport,
} from "./rpcTransport.testUtils";
import {
  encodeRpcRequestWire,
  schemaMayContainBytes,
  tryUnwrapRpcPayload,
} from "./rpcWire";

function expectOneWipedResponse(responses: readonly Uint8Array[]): void {
  expect(responses).toHaveLength(1);
  expect(responses[0]?.every((byte) => byte === 0)).toBe(true);
}

describe("@tearleads/core RPC wire fast paths", () => {
  test("encodeRpcRequestWire matches @bufbuild/protobuf toBinary byte-for-byte", () => {
    const cases: readonly {
      readonly method: string;
      readonly payload: Uint8Array;
    }[] = [
      { method: "", payload: new Uint8Array(0) },
      {
        method: "tearleads.core.v1.CoreService/Ping",
        payload: new Uint8Array(0),
      },
      { method: "", payload: new Uint8Array([1, 2, 3]) },
      {
        method: "tearleads.core.v1.HashService/Sha256",
        payload: new Uint8Array(32).fill(0x5a),
      },
      {
        method: "tearleads.core.v1.EnvelopeService/AesGcmSeal",
        payload: new Uint8Array(128).map((_, idx) => idx & 0xff),
      },
      {
        method: "tearleads.core.v1.EnvelopeService/AesGcmSeal",
        payload: new Uint8Array(16_384).map((_, idx) => (idx * 7) & 0xff),
      },
      {
        method: "tearleads.test.v1.Service/Café",
        payload: new Uint8Array([0xde, 0xad]),
      },
    ];

    for (const item of cases) {
      const expected = toBinary(
        RpcRequestSchema,
        create(RpcRequestSchema, {
          method: item.method,
          payload: item.payload,
        }),
      );
      const actual = encodeRpcRequestWire(item.method, item.payload);
      expect(actual).toEqual(expected);

      // Zeroizing the returned buffer must never corrupt the cached method prefix.
      actual.fill(0);
      const second = encodeRpcRequestWire(item.method, item.payload);
      expect(second).toEqual(expected);
    }
  });

  test("tryUnwrapRpcPayload extracts single-field payloads and rejects non-canonical envelopes", () => {
    for (const size of [0, 1, 32, 128, 16_384]) {
      const payload = new Uint8Array(size).map((_, idx) => (idx * 13) & 0xff);
      const wire = encodePayloadResponse(payload);
      const unwrapped = tryUnwrapRpcPayload(wire);
      expect(unwrapped).toEqual(payload);
    }

    // Error envelope falls back (`undefined`).
    const errorWire = toBinary(
      RpcResponseSchema,
      create(RpcResponseSchema, {
        result: {
          case: "error",
          value: { code: ErrorCode.INVALID_ARGUMENT, message: "bad input" },
        },
      }),
    );
    expect(tryUnwrapRpcPayload(errorWire)).toBeUndefined();

    // Empty envelope falls back (`undefined`).
    expect(tryUnwrapRpcPayload(new Uint8Array(0))).toBeUndefined();

    // Multi-field envelope (payload followed by error -> Protobuf last-one-wins) falls back.
    const payloadWire = encodePayloadResponse(new Uint8Array([1, 2]));
    const combined = new Uint8Array(
      payloadWire.byteLength + errorWire.byteLength,
    );
    combined.set(payloadWire, 0);
    combined.set(errorWire, payloadWire.byteLength);
    expect(tryUnwrapRpcPayload(combined)).toBeUndefined();

    // Truncated payload and overflowing varint fall back cleanly.
    expect(
      tryUnwrapRpcPayload(new Uint8Array([0x0a, 0x05, 0x01])),
    ).toBeUndefined();
    expect(
      tryUnwrapRpcPayload(new Uint8Array([0x0a, 0x80, 0x80, 0x80, 0x80, 0x10])),
    ).toBeUndefined();
  });

  test("schemaMayContainBytes classifies byte-bearing vs byte-free response schemas", () => {
    expect(schemaMayContainBytes(MlDsa87KeygenResponseSchema)).toBe(true);
    expect(schemaMayContainBytes(Sha256ResponseSchema)).toBe(true);
    expect(schemaMayContainBytes(AesGcmSealResponseSchema)).toBe(true);
    expect(schemaMayContainBytes(WrapDekResponseSchema)).toBe(true);

    expect(schemaMayContainBytes(PingResponseSchema)).toBe(false);
    expect(
      schemaMayContainBytes(ClassifyDatabaseErrorChainResponseSchema),
    ).toBe(false);
    expect(schemaMayContainBytes(PlanOrderPlacementResponseSchema)).toBe(false);
    expect(schemaMayContainBytes(CanonicalizeJsonResponseSchema)).toBe(false);
    expect(schemaMayContainBytes(MlDsa87VerifyResponseSchema)).toBe(false);
  });

  test("callCoreRpc drops top-level and nested unknown wire fields and preserves errors", () => {
    // Unknown field #99 (length-delimited bytes [0xca, 0xfe]) appended to a PingResponse.
    const pingPayload = new Uint8Array([
      0x0a,
      0x02,
      0x6f,
      0x6b, // message = "ok"
      0x9a,
      0x06,
      0x02,
      0xca,
      0xfe, // unknown field 99, wireType 2, len 2
    ]);
    const okWire = encodePayloadResponse(pingPayload);
    const ok = replayTransport(okWire);
    const decoded = callCoreRpc(
      ok.transport,
      "tearleads.core.v1.CoreService/Ping",
      PingResponseSchema,
      PingResponseSchema,
      { message: "hi" },
    );
    expect(decoded.message).toBe("ok");
    expectOneWipedResponse(ok.responses);
    expect(decoded.$unknown).toBeUndefined();

    // Nested message carrying unknown field #99 inside PlanOrderPlacementResponse.writes[0] (field 1, tag 0x0a).
    const nestedPayload = new Uint8Array([
      0x0a, 0x08, 0x0a, 0x01, 0x61, 0x9a, 0x06, 0x02, 0xde, 0xad,
    ]);
    const nested = replayTransport(encodePayloadResponse(nestedPayload));
    const nestedDecoded = callCoreRpc(
      nested.transport,
      "tearleads.viewmodels.v1.DocumentProjectorService/PlanOrderPlacement",
      PingResponseSchema,
      PlanOrderPlacementResponseSchema,
      { message: "hi" },
    );
    expect(nestedDecoded.writes).toHaveLength(1);
    expect(nestedDecoded.writes[0]?.id).toBe("a");
    expect(nestedDecoded.$unknown).toBeUndefined();
    expect(nestedDecoded.writes[0]?.$unknown).toBeUndefined();
    expectOneWipedResponse(nested.responses);

    // Multi-field envelope (payload + error) falls back to fromBinary and throws the error.
    const errWire = toBinary(
      RpcResponseSchema,
      create(RpcResponseSchema, {
        result: {
          case: "error",
          value: { code: ErrorCode.NOT_FOUND, message: "missing session" },
        },
      }),
    );
    const multiWire = new Uint8Array(okWire.byteLength + errWire.byteLength);
    multiWire.set(okWire, 0);
    multiWire.set(errWire, okWire.byteLength);
    expect(fromBinary(RpcResponseSchema, multiWire).result.case).toBe("error");
    expect(() =>
      callCoreRpc(
        replayTransport(multiWire).transport,
        "tearleads.core.v1.CoreService/Ping",
        PingResponseSchema,
        PingResponseSchema,
        { message: "hi" },
      ),
    ).toThrow(new TearleadsCoreError(ErrorCode.NOT_FOUND, "missing session"));
  });
});
