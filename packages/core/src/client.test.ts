import { beforeAll, describe, expect, test } from "bun:test";
import { create, fromBinary, toBinary } from "@bufbuild/protobuf";
import { loadLocalWasmTransport } from "./bunLoader";
import {
  PingRequestSchema,
  PingResponseSchema,
} from "./generated/tearleads/core/v1/core_pb";
import { MlDsa87VerifyBatchResponseSchema } from "./generated/tearleads/core/v1/pqc_pb";
import {
  RpcRequestSchema,
  RpcResponseSchema,
} from "./generated/tearleads/core/v1/rpc_pb";
import {
  type CoreServiceClient,
  callCoreRpc,
  createCoreServiceClient,
  createPqcClient,
  createPqcServiceClient,
  ErrorCode,
  type PqcServiceClient,
  TearleadsCoreError,
} from "./index";

describe("Generated CoreServiceClient & PqcServiceClient over Rust WASM", () => {
  let core: CoreServiceClient;
  let pqc: PqcServiceClient;
  let coreVersion: string;

  beforeAll(async () => {
    const transport = await loadLocalWasmTransport();
    coreVersion = transport.coreVersion();
    core = createCoreServiceClient(transport);
    pqc = createPqcServiceClient(transport);
  });

  test("round-trips ping requests and reports core version", () => {
    const result = core.ping({ message: "hello from bun" });
    expect(result.message).toBe("hello from bun");
    expect(result.coreVersion).toBe(coreVersion);
    expect(result.coreVersion).toMatch(/^\d+\.\d+\.\d+/);
  });

  test("computes SHA-256 matching NIST empty vector", () => {
    const result = core.sha256({ data: new Uint8Array() });
    expect(result.hex).toBe(
      "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
    );
    expect(result.digest.length).toBe(32);
  });

  test("computes domain-separated canonical envelope hashes", () => {
    const hello = new TextEncoder().encode("hello");
    const kat = core.canonicalEnvelopeHash({
      domain: "tearleads.envelope",
      version: 1,
      payload: hello,
    });
    expect(kat.hex).toBe(
      "1a795630a2278a362a7e9cce2ef47fa0888709c418bd0aa6380249382e1b1662",
    );

    const payload = new TextEncoder().encode("tearleads payload");
    const v1 = core.canonicalEnvelopeHash({
      domain: "tearleads.envelope",
      version: 1,
      payload,
    });
    const v2 = core.canonicalEnvelopeHash({
      domain: "tearleads.envelope",
      version: 2,
      payload,
    });
    const other = core.canonicalEnvelopeHash({
      domain: "tearleads.other",
      version: 1,
      payload,
    });

    expect(v1.digest.length).toBe(32);
    expect(v1.hex).not.toBe(v2.hex);
    expect(v1.hex).not.toBe(other.hex);
    expect(v2.hex).not.toBe(other.hex);
  });

  test("returns structured domain and unimplemented errors across FFI", async () => {
    const transport = await loadLocalWasmTransport();
    const expectCoreError = (fn: () => unknown, expectedCode: ErrorCode) => {
      let caught: unknown;
      try {
        fn();
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(TearleadsCoreError);
      if (caught instanceof TearleadsCoreError) {
        expect(caught.code).toBe(expectedCode);
      }
    };

    expectCoreError(
      () =>
        core.canonicalEnvelopeHash({
          domain: "",
          version: 1,
          payload: new Uint8Array([1, 2, 3]),
        }),
      ErrorCode.INVALID_ARGUMENT,
    );

    expectCoreError(
      () =>
        core.canonicalEnvelopeHash({
          domain: "tearleads.envelope",
          payload: new Uint8Array([1, 2, 3]),
        }),
      ErrorCode.INVALID_ARGUMENT,
    );

    // Valid method name with corrupt payload bytes returns DECODE_ERROR.
    const corruptPayloadResp = fromBinary(
      RpcResponseSchema,
      transport.dispatch(
        toBinary(
          RpcRequestSchema,
          create(RpcRequestSchema, {
            method: "tearleads.core.v1.CoreService/Ping",
            payload: new Uint8Array([0xff, 0xff, 0xff, 0xff, 0xff]),
          }),
        ),
      ),
    );
    expect(corruptPayloadResp.result.case).toBe("error");
    if (corruptPayloadResp.result.case === "error") {
      expect(corruptPayloadResp.result.value.code).toBe(ErrorCode.DECODE_ERROR);
    }

    expectCoreError(
      () =>
        callCoreRpc(
          transport,
          "tearleads.core.v1.UnknownService/Missing",
          PingRequestSchema,
          PingResponseSchema,
          { message: "x" },
        ),
      ErrorCode.UNIMPLEMENTED,
    );

    const emptyResponseTransport = {
      coreVersion: () => "0.0.0-test",
      dispatch: () => toBinary(RpcResponseSchema, create(RpcResponseSchema)),
    };
    expectCoreError(
      () =>
        createCoreServiceClient(emptyResponseTransport).ping({ message: "x" }),
      ErrorCode.INTERNAL,
    );
  });

  test("ML-DSA-87 keygen, sign, verify, and batch verify match Noble FIPS 204 vectors", () => {
    const seed = new Uint8Array(32).map((_, i) => i);
    const { publicKey, secretKey } = pqc.mlDsa87Keygen({ seed });
    expect(publicKey.length).toBe(2592);
    expect(secretKey.length).toBe(4896);
    expect(core.sha256({ data: publicKey }).hex).toBe(
      "91dc389cfaa01470b7f66eee45a4ae9026d154817c754dfe22298b3fa241ffcd",
    );
    expect(core.sha256({ data: secretKey }).hex).toBe(
      "764d3e223ed90c07bc91a0ab6ecd170e5c66ffe39f7039298596039a36005435",
    );

    const message = new TextEncoder().encode("tearleads fips204 test vector");
    const { signature: sigDet } = pqc.mlDsa87Sign({
      message,
      secretKey,
      deterministic: true,
    });
    expect(sigDet.length).toBe(4627);
    expect(core.sha256({ data: sigDet }).hex).toBe(
      "e0ae199f5752baa7e15038df2a6a174f17947a4f66d105c25f21ad18be3a4a1a",
    );
    expect(
      pqc.mlDsa87Verify({ signature: sigDet, message, publicKey }).valid,
    ).toBe(true);
    expect(
      pqc.mlDsa87Verify({
        signature: sigDet,
        message: new TextEncoder().encode("tampered"),
        publicKey,
      }).valid,
    ).toBe(false);

    const randomness = new Uint8Array(32).map((_, i) => 200 + i);
    const { signature: sigHedged } = pqc.mlDsa87Sign({
      message,
      secretKey,
      randomness,
    });
    expect(core.sha256({ data: sigHedged }).hex).toBe(
      "930638af6913c596a57f55fe1b8c5cf0c3fee04094dc95a6a81d793a3e46b1f0",
    );

    const batch = pqc.mlDsa87VerifyBatch({
      items: [
        { signature: sigDet, message, publicKey },
        { signature: sigHedged, message, publicKey },
        {
          signature: sigDet,
          message: new TextEncoder().encode("wrong"),
          publicKey,
        },
      ],
    });
    expect(batch.allValid).toBe(false);
    expect(batch.results).toEqual([true, true, false]);
  });

  test("rejects empty ML-DSA-87 batches and invalid signing/KEM arguments", () => {
    const expectInvalidArgument = (fn: () => unknown) => {
      let caught: unknown;
      try {
        fn();
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(TearleadsCoreError);
      if (caught instanceof TearleadsCoreError) {
        expect(caught.code).toBe(ErrorCode.INVALID_ARGUMENT);
      }
    };

    expectInvalidArgument(() => pqc.mlDsa87VerifyBatch({ items: [] }));
    expectInvalidArgument(() =>
      pqc.mlDsa87Keygen({ seed: new Uint8Array(31) }),
    );
    expectInvalidArgument(() =>
      pqc.mlKem1024Keygen({ seed: new Uint8Array(63) }),
    );

    const seed = new Uint8Array(32).map((_, i) => i);
    const { publicKey, secretKey } = pqc.mlDsa87Keygen({ seed });
    const message = new TextEncoder().encode("negative test");

    // Hedged signing without randomness is rejected in Rust.
    expectInvalidArgument(() => pqc.mlDsa87Sign({ message, secretKey }));
    // Deterministic signing with randomness is rejected in Rust.
    expectInvalidArgument(() =>
      pqc.mlDsa87Sign({
        message,
        secretKey,
        deterministic: true,
        randomness: new Uint8Array(32),
      }),
    );
    expectInvalidArgument(() =>
      pqc.mlDsa87Sign({
        message,
        secretKey,
        randomness: new Uint8Array(16),
      }),
    );
    expectInvalidArgument(() =>
      pqc.mlDsa87Sign({
        message,
        secretKey,
        deterministic: true,
        context: new Uint8Array(256),
      }),
    );

    const context = new TextEncoder().encode("tearleads.test.ctx");
    const { signature: sigCtx } = pqc.mlDsa87Sign({
      message,
      secretKey,
      deterministic: true,
      context,
    });
    expect(
      pqc.mlDsa87Verify({ signature: sigCtx, message, publicKey, context })
        .valid,
    ).toBe(true);
    expect(
      pqc.mlDsa87Verify({ signature: sigCtx, message, publicKey }).valid,
    ).toBe(false);
    expect(
      pqc.mlDsa87Verify({
        signature: sigCtx,
        message,
        publicKey,
        context: new Uint8Array(256),
      }).valid,
    ).toBe(false);

    expectInvalidArgument(() =>
      pqc.mlKem1024Encapsulate({
        publicKey: new Uint8Array(1568).fill(0xff),
        seed: new Uint8Array(32),
      }),
    );
    expectInvalidArgument(() =>
      pqc.mlKem1024Decapsulate({
        ciphertext: new Uint8Array(10),
        secretKey: new Uint8Array(3168),
      }),
    );
  });

  test("ML-KEM-1024 keygen, validate, encapsulate, and decapsulate match Noble FIPS 203 vectors", () => {
    const seed = new Uint8Array(64).map((_, i) => i);
    const { publicKey, secretKey } = pqc.mlKem1024Keygen({ seed });
    expect(publicKey.length).toBe(1568);
    expect(secretKey.length).toBe(3168);
    expect(pqc.mlKem1024ValidatePublicKey({ publicKey }).valid).toBe(true);
    expect(
      pqc.mlKem1024ValidatePublicKey({
        publicKey: new Uint8Array(1568).fill(0xff),
      }).valid,
    ).toBe(false);
    expect(core.sha256({ data: publicKey }).hex).toBe(
      "c7b8fa0aa471d5ae18922d6ccad5b31e1d84f92ae723abfd13747018740a8530",
    );
    expect(core.sha256({ data: secretKey }).hex).toBe(
      "3a2a676c5a242ee683cb6097c8f3e64fbef4d90267f9250ec2beab8f99621fad",
    );

    const encSeed = new Uint8Array(32).map((_, i) => 100 + i);
    const { ciphertext, sharedSecret } = pqc.mlKem1024Encapsulate({
      publicKey,
      seed: encSeed,
    });
    expect(ciphertext.length).toBe(1568);
    expect(sharedSecret.length).toBe(32);
    expect(core.sha256({ data: ciphertext }).hex).toBe(
      "1fe22ad629280fa1dc35fb4e640ab7cef0eae704976517f163d599966f231e9d",
    );
    expect(Buffer.from(sharedSecret).toString("hex")).toBe(
      "f64fab54e0b56ccc058bf30d5d5d9dc2023e266432bf4e8009fbbaf3c8602331",
    );

    const { sharedSecret: decapsulated } = pqc.mlKem1024Decapsulate({
      ciphertext,
      secretKey,
    });
    expect(decapsulated).toEqual(sharedSecret);
  });

  test("createPqcClient provides CSPRNG defaults and validates batch consistency", async () => {
    const transport = await loadLocalWasmTransport();
    const safePqc = createPqcClient(transport);

    const dsaPair = safePqc.mlDsa87Keygen({
      seed: new Uint8Array(32).map((_, i) => i),
    });
    const message = new TextEncoder().encode("hedged default");
    const sigA = safePqc.mlDsa87Sign({
      message,
      secretKey: dsaPair.secretKey,
    }).signature;
    const sigB = safePqc.mlDsa87Sign({
      message,
      secretKey: dsaPair.secretKey,
    }).signature;
    expect(sigA).not.toEqual(sigB);
    expect(
      safePqc.mlDsa87Verify({
        signature: sigA,
        message,
        publicKey: dsaPair.publicKey,
      }).valid,
    ).toBe(true);
    expect(
      safePqc.mlDsa87Verify({
        signature: sigB,
        message,
        publicKey: dsaPair.publicKey,
      }).valid,
    ).toBe(true);

    const kemPair = safePqc.mlKem1024Keygen({
      seed: new Uint8Array(64).map((_, i) => i),
    });
    const encA = safePqc.mlKem1024Encapsulate({ publicKey: kemPair.publicKey });
    const encB = safePqc.mlKem1024Encapsulate({ publicKey: kemPair.publicKey });
    expect(encA.ciphertext).not.toEqual(encB.ciphertext);
    expect(
      safePqc.mlKem1024Decapsulate({
        ciphertext: encA.ciphertext,
        secretKey: kemPair.secretKey,
      }).sharedSecret,
    ).toEqual(encA.sharedSecret);

    const sampleItem = {
      signature: new Uint8Array(1),
      message: new Uint8Array(1),
      publicKey: new Uint8Array(1),
    };
    const makeFaultyPqc = (allValid: boolean, results: boolean[]) =>
      createPqcClient({
        coreVersion: () => "0.0.0-test",
        dispatch: () =>
          toBinary(
            RpcResponseSchema,
            create(RpcResponseSchema, {
              result: {
                case: "payload",
                value: toBinary(
                  MlDsa87VerifyBatchResponseSchema,
                  create(MlDsa87VerifyBatchResponseSchema, {
                    allValid,
                    results,
                  }),
                ),
              },
            }),
          ),
      });

    const expectInternal = (fn: () => unknown) => {
      let caught: unknown;
      try {
        fn();
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(TearleadsCoreError);
      if (caught instanceof TearleadsCoreError) {
        expect(caught.code).toBe(ErrorCode.INTERNAL);
      }
    };

    expectInternal(() =>
      makeFaultyPqc(true, [true]).mlDsa87VerifyBatch({
        items: [sampleItem, sampleItem],
      }),
    );
    expectInternal(() =>
      makeFaultyPqc(true, [true, false]).mlDsa87VerifyBatch({
        items: [sampleItem, sampleItem],
      }),
    );
    expectInternal(() =>
      makeFaultyPqc(false, [true, true]).mlDsa87VerifyBatch({
        items: [sampleItem, sampleItem],
      }),
    );
  });
});
