import { beforeAll, describe, expect, test } from "bun:test";
import { create, toBinary } from "@bufbuild/protobuf";
import { loadLocalWasmTransport } from "./bunLoader";
import {
  CoreResponseSchema,
  MlDsa87VerifyBatchResponseSchema,
} from "./generated/tearleads/core/v1/core_pb";
import { ErrorCode, TearleadsCoreClient, TearleadsCoreError } from "./index";

describe("TearleadsCoreClient over Rust WASM + Protobuf", () => {
  let client: TearleadsCoreClient;

  beforeAll(async () => {
    const transport = await loadLocalWasmTransport();
    client = new TearleadsCoreClient(transport);
  });

  test("round-trips ping requests and reports core version", () => {
    const result = client.ping("hello from bun");
    expect(result.message).toBe("hello from bun");
    expect(result.coreVersion).toBe(client.version());
    expect(result.coreVersion).toMatch(/^\d+\.\d+\.\d+/);
  });

  test("computes SHA-256 matching NIST empty vector", () => {
    const result = client.sha256(new Uint8Array());
    expect(result.hex).toBe(
      "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
    );
    expect(result.digest.length).toBe(32);
  });

  test("computes domain-separated canonical envelope hashes", () => {
    const hello = new TextEncoder().encode("hello");
    const kat = client.canonicalEnvelopeHash("tearleads.envelope", 1, hello);
    expect(kat.hex).toBe(
      "1a795630a2278a362a7e9cce2ef47fa0888709c418bd0aa6380249382e1b1662",
    );

    const payload = new TextEncoder().encode("tearleads payload");
    const v1 = client.canonicalEnvelopeHash("tearleads.envelope", 1, payload);
    const v2 = client.canonicalEnvelopeHash("tearleads.envelope", 2, payload);
    const other = client.canonicalEnvelopeHash("tearleads.other", 1, payload);

    expect(v1.digest.length).toBe(32);
    expect(v1.hex).not.toBe(v2.hex);
    expect(v1.hex).not.toBe(other.hex);
    expect(v2.hex).not.toBe(other.hex);
  });

  test("returns structured domain errors instead of panicking across FFI", () => {
    let caught: unknown;
    try {
      client.canonicalEnvelopeHash("", 1, new Uint8Array([1, 2, 3]));
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(TearleadsCoreError);
    if (caught instanceof TearleadsCoreError) {
      expect(caught.code).toBe(ErrorCode.INVALID_ARGUMENT);
      expect(caught.message).toContain("domain must not be empty");
    }
  });

  test("ML-DSA-87 keygen, sign, verify, and batch verify match Noble FIPS 204 vectors", () => {
    const seed = new Uint8Array(32).map((_, i) => i);
    const { publicKey, secretKey } = client.mlDsa87Keygen(seed);
    expect(publicKey.length).toBe(2592);
    expect(secretKey.length).toBe(4896);
    expect(client.sha256(publicKey).hex).toBe(
      "91dc389cfaa01470b7f66eee45a4ae9026d154817c754dfe22298b3fa241ffcd",
    );
    expect(client.sha256(secretKey).hex).toBe(
      "764d3e223ed90c07bc91a0ab6ecd170e5c66ffe39f7039298596039a36005435",
    );

    const message = new TextEncoder().encode("tearleads fips204 test vector");
    const sigDet = client.mlDsa87Sign(message, secretKey, {
      deterministic: true,
    });
    expect(sigDet.length).toBe(4627);
    expect(client.sha256(sigDet).hex).toBe(
      "e0ae199f5752baa7e15038df2a6a174f17947a4f66d105c25f21ad18be3a4a1a",
    );
    expect(client.mlDsa87Verify(sigDet, message, publicKey)).toBe(true);
    expect(
      client.mlDsa87Verify(
        sigDet,
        new TextEncoder().encode("tampered"),
        publicKey,
      ),
    ).toBe(false);

    // Default signing is hedged using fresh randomness each call.
    const sigDefaultA = client.mlDsa87Sign(message, secretKey);
    const sigDefaultB = client.mlDsa87Sign(message, secretKey);
    expect(client.mlDsa87Verify(sigDefaultA, message, publicKey)).toBe(true);
    expect(client.mlDsa87Verify(sigDefaultB, message, publicKey)).toBe(true);
    expect(sigDefaultA).not.toEqual(sigDefaultB);

    const randomness = new Uint8Array(32).map((_, i) => 200 + i);
    const sigHedged = client.mlDsa87Sign(message, secretKey, { randomness });
    expect(client.sha256(sigHedged).hex).toBe(
      "930638af6913c596a57f55fe1b8c5cf0c3fee04094dc95a6a81d793a3e46b1f0",
    );

    const batch = client.mlDsa87VerifyBatch([
      { signature: sigDet, message, publicKey },
      { signature: sigHedged, message, publicKey },
      {
        signature: sigDet,
        message: new TextEncoder().encode("wrong"),
        publicKey,
      },
    ]);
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

    expectInvalidArgument(() => client.mlDsa87VerifyBatch([]));
    expectInvalidArgument(() => client.mlDsa87Keygen(new Uint8Array(31)));
    expectInvalidArgument(() => client.mlKem1024Keygen(new Uint8Array(63)));

    const seed = new Uint8Array(32).map((_, i) => i);
    const { publicKey, secretKey } = client.mlDsa87Keygen(seed);
    const message = new TextEncoder().encode("negative test");

    expectInvalidArgument(() =>
      client.mlDsa87Sign(message, secretKey, {
        deterministic: true,
        randomness: new Uint8Array(32),
      }),
    );
    expectInvalidArgument(() =>
      client.mlDsa87Sign(message, secretKey, {
        randomness: new Uint8Array(16),
      }),
    );
    expectInvalidArgument(() =>
      client.mlDsa87Sign(message, secretKey, {
        deterministic: true,
        context: new Uint8Array(256),
      }),
    );

    const context = new TextEncoder().encode("tearleads.test.ctx");
    const sigCtx = client.mlDsa87Sign(message, secretKey, {
      deterministic: true,
      context,
    });
    expect(client.mlDsa87Verify(sigCtx, message, publicKey, context)).toBe(
      true,
    );
    expect(client.mlDsa87Verify(sigCtx, message, publicKey)).toBe(false);
    expect(
      client.mlDsa87Verify(sigCtx, message, publicKey, new Uint8Array(256)),
    ).toBe(false);

    expectInvalidArgument(() =>
      client.mlKem1024Encapsulate(
        new Uint8Array(1568).fill(0xff),
        new Uint8Array(32),
      ),
    );
    expectInvalidArgument(() =>
      client.mlKem1024Decapsulate(new Uint8Array(10), new Uint8Array(3168)),
    );
  });

  test("ML-KEM-1024 keygen, validate, encapsulate, and decapsulate match Noble FIPS 203 vectors", () => {
    const seed = new Uint8Array(64).map((_, i) => i);
    const { publicKey, secretKey } = client.mlKem1024Keygen(seed);
    expect(publicKey.length).toBe(1568);
    expect(secretKey.length).toBe(3168);
    expect(client.mlKem1024IsValidPublicKey(publicKey)).toBe(true);
    expect(
      client.mlKem1024IsValidPublicKey(new Uint8Array(1568).fill(0xff)),
    ).toBe(false);
    expect(client.sha256(publicKey).hex).toBe(
      "c7b8fa0aa471d5ae18922d6ccad5b31e1d84f92ae723abfd13747018740a8530",
    );
    expect(client.sha256(secretKey).hex).toBe(
      "3a2a676c5a242ee683cb6097c8f3e64fbef4d90267f9250ec2beab8f99621fad",
    );

    const encSeed = new Uint8Array(32).map((_, i) => 100 + i);
    const { ciphertext, sharedSecret } = client.mlKem1024Encapsulate(
      publicKey,
      encSeed,
    );
    expect(ciphertext.length).toBe(1568);
    expect(sharedSecret.length).toBe(32);
    expect(client.sha256(ciphertext).hex).toBe(
      "1fe22ad629280fa1dc35fb4e640ab7cef0eae704976517f163d599966f231e9d",
    );
    expect(Buffer.from(sharedSecret).toString("hex")).toBe(
      "f64fab54e0b56ccc058bf30d5d5d9dc2023e266432bf4e8009fbbaf3c8602331",
    );

    const decapsulated = client.mlKem1024Decapsulate(ciphertext, secretKey);
    expect(decapsulated).toEqual(sharedSecret);

    // Default encapsulation generates fresh 32-byte randomness each call.
    const encA = client.mlKem1024Encapsulate(publicKey);
    const encB = client.mlKem1024Encapsulate(publicKey);
    expect(encA.ciphertext).not.toEqual(encB.ciphertext);
    expect(client.mlKem1024Decapsulate(encA.ciphertext, secretKey)).toEqual(
      encA.sharedSecret,
    );
    expect(client.mlKem1024Decapsulate(encB.ciphertext, secretKey)).toEqual(
      encB.sharedSecret,
    );
  });

  test("rejects inconsistent batch verification responses from transport", () => {
    const sampleItem = {
      signature: new Uint8Array(1),
      message: new Uint8Array(1),
      publicKey: new Uint8Array(1),
    };

    const makeFaultyClient = (allValid: boolean, results: boolean[]) =>
      new TearleadsCoreClient({
        coreVersion: () => "0.0.0-test",
        dispatch: () =>
          toBinary(
            CoreResponseSchema,
            create(CoreResponseSchema, {
              payload: {
                case: "mlDsa87VerifyBatch",
                value: create(MlDsa87VerifyBatchResponseSchema, {
                  allValid,
                  results,
                }),
              },
            }),
          ),
      });

    const expectInternalError = (fn: () => unknown) => {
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

    // Wrong result count for 2 submitted items.
    const truncatedClient = makeFaultyClient(true, [true]);
    expectInternalError(() =>
      truncatedClient.mlDsa87VerifyBatch([sampleItem, sampleItem]),
    );

    // `allValid: true` contradicts `results: [true, false]`.
    const inconsistentClient = makeFaultyClient(true, [true, false]);
    expectInternalError(() =>
      inconsistentClient.mlDsa87VerifyBatch([sampleItem, sampleItem]),
    );
  });
});
