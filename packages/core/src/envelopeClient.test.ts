import { beforeAll, describe, expect, test } from "bun:test";
import { create, toBinary } from "@bufbuild/protobuf";
import { loadLocalWasmTransport } from "./bunLoader";
import { createEnvelopeServiceClient } from "./generated/tearleads/core/v1/envelope_client";
import { WrapDekResponseSchema } from "./generated/tearleads/core/v1/envelope_pb";
import { createPqcServiceClient } from "./generated/tearleads/core/v1/pqc_client";
import { RpcResponseSchema } from "./generated/tearleads/core/v1/rpc_pb";
import {
  type CoreWasmTransport,
  createEnvelopeClient,
  type EnvelopeServiceClient,
  ErrorCode,
  TearleadsCoreError,
  UnwrapDekRefusal,
  WrapDekRefusal,
} from "./index";

function pattern(length: number, multiplier: number, offset: number) {
  return new Uint8Array(length).map(
    (_, index) => (index * multiplier + offset) & 0xff,
  );
}

function hex(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("hex");
}

describe("EnvelopeService over Rust WASM", () => {
  let transport: CoreWasmTransport;
  let envelope: EnvelopeServiceClient;
  let publicKey: Uint8Array;
  let secretKey: Uint8Array;
  const dek = pattern(32, 17, 5);

  beforeAll(async () => {
    transport = await loadLocalWasmTransport();
    envelope = createEnvelopeClient(transport);
    ({ publicKey, secretKey } = createPqcServiceClient(
      transport,
    ).mlKem1024Keygen({ seed: pattern(64, 1, 0) }));
  });

  test("AES-256-GCM seals the GCM specification vector and reports a failed tag", () => {
    // McGrew and Viega test case 16: AES-256, 96-bit IV, additional data.
    const key = Buffer.from(
      "feffe9928665731c6d6a8f9467308308feffe9928665731c6d6a8f9467308308",
      "hex",
    );
    const iv = Buffer.from("cafebabefacedbaddecaf888", "hex");
    const plaintext = Buffer.from(
      "d9313225f88406e5a55909c5aff5269a86a7a9531534f7da2e4c303d8a318a721c3c0c95956809532fcf0e2449a6b525b16aedf5aa0de657ba637b39",
      "hex",
    );
    const additionalData = Buffer.from(
      "feedfacedeadbeeffeedfacedeadbeefabaddad2",
      "hex",
    );
    const { ciphertext } = envelope.aesGcmSeal({
      key,
      iv,
      plaintext,
      additionalData,
    });
    expect(hex(ciphertext)).toBe(
      "522dc1f099567d07f47f37a32a84427d643a8cdcbfe5c0c97598a2bd2555d1aa8cb08e48590dbb3da7b08b1056828838c5f61e6393ba7a0abcc9f66276fc6ece0f4e1768cddf8853bb2d551b",
    );

    const opened = envelope.aesGcmOpen({ key, iv, ciphertext, additionalData });
    expect(opened.authenticated).toBe(true);
    expect(hex(opened.plaintext)).toBe(hex(plaintext));

    const refused = envelope.aesGcmOpen({ key, iv, ciphertext });
    expect(refused.authenticated).toBe(false);
    expect(refused.plaintext).toHaveLength(0);
  });

  test("an explicit encapsulation seed reproduces the WebCrypto wrap it replaced", () => {
    const wrap = () =>
      envelope.wrapDek({
        dek,
        recipients: [{ publicKey, encapsulationSeed: pattern(32, 1, 100) }],
      });
    const [entry] = wrap().wrapped;
    expect(entry?.keyFingerprint).toBe(
      "c7b8fa0aa471d5ae18922d6ccad5b31e1d84f92ae723abfd13747018740a8530",
    );
    expect(hex(entry?.wrappedKey ?? new Uint8Array())).toBe(
      "dc666467e4bc3c7028b450b89ce1e19cb3e262d78175aeddd423d82e35b4ae6a25bd553aa8f7a8ed4fe43182d1a3c774",
    );
    expect(wrap().wrapped).toEqual(wrap().wrapped);

    const opened = envelope.unwrapDek({
      recipients: wrap().wrapped,
      secretKey,
    });
    expect(opened.refusal).toBe(UnwrapDekRefusal.UNSPECIFIED);
    expect(hex(opened.dek)).toBe(hex(dek));
  });

  test("wraps draw a fresh encapsulation seed for each recipient that names none", () => {
    const other = createPqcServiceClient(transport).mlKem1024Keygen({
      seed: pattern(64, 1, 1),
    });
    const wrap = () =>
      envelope.wrapDek({
        dek,
        recipients: [{ publicKey }, { publicKey: other.publicKey }],
      });
    const first = wrap();
    const second = wrap();
    expect(first.refusal).toBe(WrapDekRefusal.UNSPECIFIED);
    expect(first.wrapped).toHaveLength(2);
    const ciphertexts = [...first.wrapped, ...second.wrapped].map((entry) =>
      hex(entry.kemCiphertext),
    );
    expect(new Set(ciphertexts).size).toBe(4);
    // The generated client draws nothing: the core refuses a missing seed.
    expect(() =>
      createEnvelopeServiceClient(transport).wrapDek({
        dek,
        recipients: [{ publicKey }],
      }),
    ).toThrow("ML-KEM-1024 encapsulation seed must be 32 bytes");

    const associatedData = new TextEncoder().encode("binding");
    const contentKeyWrap = () =>
      envelope.wrapContentKey({ publicKey, contentKey: dek, associatedData });
    expect(hex(contentKeyWrap().kemCiphertext)).not.toBe(
      hex(contentKeyWrap().kemCiphertext),
    );
    const wrapped = contentKeyWrap();
    const opened = envelope.unwrapContentKey({
      secretKey,
      kemCiphertext: wrapped.kemCiphertext,
      wrappedKey: wrapped.wrappedKey,
      associatedData,
    });
    expect(opened.authenticated).toBe(true);
    expect(hex(opened.contentKey)).toBe(hex(dek));
    expect(
      envelope.unwrapContentKey({
        secretKey,
        kemCiphertext: wrapped.kemCiphertext,
        wrappedKey: wrapped.wrappedKey,
        associatedData: new TextEncoder().encode("other binding"),
      }).authenticated,
    ).toBe(false);
  });

  test("a refused wrap is a response and an invalid key is an error", () => {
    expect(envelope.wrapDek({ dek, recipients: [] }).refusal).toBe(
      WrapDekRefusal.NO_RECIPIENTS,
    );
    const shortKey = envelope.wrapDek({
      dek,
      recipients: [{ publicKey }, { publicKey: publicKey.subarray(1) }],
    });
    expect(shortKey.refusal).toBe(WrapDekRefusal.PUBLIC_KEY_LENGTH);
    expect(shortKey.refusedRecipientIndex).toBe(1);

    let caught: unknown;
    try {
      envelope.wrapDek({
        dek,
        recipients: [{ publicKey: new Uint8Array(1568).fill(0xff) }],
      });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(TearleadsCoreError);
    if (caught instanceof TearleadsCoreError) {
      expect(caught.code).toBe(ErrorCode.INVALID_ARGUMENT);
    }
  });

  test("an accepted wrap with the wrong entry count is refused at the boundary", () => {
    const shortTransport: CoreWasmTransport = {
      coreVersion: () => "0.0.0-test",
      dispatch: () =>
        toBinary(
          RpcResponseSchema,
          create(RpcResponseSchema, {
            result: {
              case: "payload",
              value: toBinary(
                WrapDekResponseSchema,
                create(WrapDekResponseSchema),
              ),
            },
          }),
        ),
    };
    // One recipient with no entry back, and no recipient with no refusal.
    for (const recipients of [[{ publicKey }], []]) {
      let caught: unknown;
      try {
        createEnvelopeClient(shortTransport).wrapDek({ dek, recipients });
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(TearleadsCoreError);
      if (caught instanceof TearleadsCoreError) {
        expect(caught.code).toBe(ErrorCode.INTERNAL);
        expect(caught.message).toContain(
          `0 entries for ${recipients.length} recipients`,
        );
      }
    }
  });

  test("returned keys and ciphertexts own their buffers and wire buffers are wiped", () => {
    const requests: Uint8Array[] = [];
    const responses: Uint8Array[] = [];
    const spy: CoreWasmTransport = {
      coreVersion: () => transport.coreVersion(),
      dispatch(requestBytes) {
        requests.push(requestBytes);
        const responseBytes = transport.dispatch(requestBytes);
        responses.push(responseBytes);
        return responseBytes;
      },
    };
    const spied = createEnvelopeClient(spy);
    const [entry] = spied.wrapDek({ dek, recipients: [{ publicKey }] }).wrapped;
    if (!entry) throw new Error("Expected one wrapped entry");
    expect(entry.kemCiphertext.buffer).not.toBe(entry.wrappedKey.buffer);
    expect(entry.kemCiphertext.buffer.byteLength).toBe(1568);

    const opened = spied.unwrapDek({ recipients: [entry], secretKey });
    expect(opened.dek.buffer.byteLength).toBe(dek.byteLength);
    expect(hex(opened.dek)).toBe(hex(dek));

    expect(requests).toHaveLength(2);
    for (const buffer of [...requests, ...responses]) {
      expect(buffer.byteLength).toBeGreaterThan(0);
      expect(buffer.every((byte) => byte === 0)).toBe(true);
    }
  });
});
