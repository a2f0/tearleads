import { beforeAll, describe, expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import { create, fromBinary, toBinary } from "@bufbuild/protobuf";
import { loadLocalWasmTransport } from "./bunLoader";
import { createIdentityServiceClient } from "./generated/tearleads/core/v1/identity_client";
import {
  CreateSeedPhraseRequestSchema,
  DeriveIdentityKeyPairsResponseSchema,
  UserIdentityBundleFingerprintRequestSchema,
  UserIdentityBundleFingerprintResponseSchema,
} from "./generated/tearleads/core/v1/identity_pb";
import {
  RpcRequestSchema,
  RpcResponseSchema,
} from "./generated/tearleads/core/v1/rpc_pb";
import {
  type CoreWasmTransport,
  createIdentityClient,
  ErrorCode,
  type IdentityServiceClient,
  SeedPhraseStatus,
  TearleadsCoreError,
} from "./index";
import { callCoreRpc } from "./rpc";

const ZERO_ENTROPY_PHRASE = `${"abandon ".repeat(23)}art`;
const ALL_ONES_PHRASE = `${"zoo ".repeat(23)}vote`;

function fingerprint(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function coreError(run: () => unknown): TearleadsCoreError {
  try {
    run();
  } catch (error) {
    if (error instanceof TearleadsCoreError) {
      return error;
    }
    throw error;
  }
  throw new Error("expected a TearleadsCoreError");
}

describe("Generated IdentityServiceClient over Rust WASM", () => {
  let transport: CoreWasmTransport;
  let identity: IdentityServiceClient;

  beforeAll(async () => {
    transport = await loadLocalWasmTransport();
    identity = createIdentityServiceClient(transport);
  });

  test("encodes entropy as the BIP-39 reference phrases and refuses other lengths", () => {
    expect(
      identity.createSeedPhrase({ entropy: new Uint8Array(32) }).seedPhrase,
    ).toBe(ZERO_ENTROPY_PHRASE);
    expect(
      identity.createSeedPhrase({ entropy: new Uint8Array(32).fill(0xff) })
        .seedPhrase,
    ).toBe(ALL_ONES_PHRASE);

    for (const length of [0, 16, 31, 33]) {
      const error = coreError(() =>
        identity.createSeedPhrase({ entropy: new Uint8Array(length) }),
      );
      expect(error.code).toBe(ErrorCode.INVALID_ARGUMENT);
      expect(error.message).toContain("must be 32 bytes");
    }
  });

  test("normalizes and validates what a person types", () => {
    const typed = `  ${ALL_ONES_PHRASE.toUpperCase().replaceAll(" ", "　\n")} `;
    expect(identity.normalizeSeedPhrase({ seedPhrase: typed }).seedPhrase).toBe(
      ALL_ONES_PHRASE,
    );
    expect(identity.validateSeedPhrase({ seedPhrase: typed }).status).toBe(
      SeedPhraseStatus.VALID,
    );
    expect(identity.validateSeedPhrase({ seedPhrase: "zoo vote" }).status).toBe(
      SeedPhraseStatus.WRONG_WORD_COUNT,
    );
    expect(
      identity.validateSeedPhrase({
        seedPhrase: ALL_ONES_PHRASE.replace("vote", "bitcoin"),
      }).status,
    ).toBe(SeedPhraseStatus.UNKNOWN_WORD);
    expect(
      identity.validateSeedPhrase({
        seedPhrase: ALL_ONES_PHRASE.replace("vote", "zoo"),
      }).status,
    ).toBe(SeedPhraseStatus.INVALID_CHECKSUM);
    expect(identity.validateSeedPhrase().status).toBe(
      SeedPhraseStatus.WRONG_WORD_COUNT,
    );
  });

  test("derives both identity key pairs in one call, on isolated buffers", () => {
    const response = identity.deriveIdentityKeyPairs({
      seedPhrase: ALL_ONES_PHRASE.toUpperCase(),
    });
    expect(response.status).toBe(SeedPhraseStatus.VALID);
    expect(response.seedPhrase).toBe(ALL_ONES_PHRASE);
    const keyPairs = response.keyPairs;
    if (!keyPairs) {
      throw new Error("expected key pairs");
    }
    // The fingerprints @tearleads/crypto pins for this recovery phrase.
    expect(fingerprint(keyPairs.signingPublicKey)).toBe(
      "5c265c2c8aaee3309e7f46e9bcc571f0b1ccac28143c6126dda550189c197519",
    );
    expect(fingerprint(keyPairs.signingSecretKey)).toBe(
      "395ffe51aa0afd0a4861a7f7015a3f552207a76dc583e6025adb2bb6962f8c34",
    );
    expect(fingerprint(keyPairs.encapsulationPublicKey)).toBe(
      "8aaf4a137f640e4a6f3b1a00053ea39f42e497600909361ab8477ba910ab57d7",
    );
    expect(fingerprint(keyPairs.encapsulationSecretKey)).toBe(
      "308bec3fc6ec4584f80c4cd9fa7029f17d5d0502148ec8f4e1bfb58d1d4f74a8",
    );

    const buffers = new Set([
      keyPairs.signingPublicKey.buffer,
      keyPairs.signingSecretKey.buffer,
      keyPairs.encapsulationPublicKey.buffer,
      keyPairs.encapsulationSecretKey.buffer,
    ]);
    expect(buffers.size).toBe(4);
    expect(keyPairs.signingSecretKey.byteOffset).toBe(0);
    expect(keyPairs.signingSecretKey.buffer.byteLength).toBe(4896);

    const refused = identity.deriveIdentityKeyPairs({
      seedPhrase: ALL_ONES_PHRASE.replace("vote", "zoo"),
    });
    expect(refused.status).toBe(SeedPhraseStatus.INVALID_CHECKSUM);
    expect(refused.seedPhrase).toBe("");
    expect(refused.keyPairs).toBeUndefined();
  });

  test("computes the identity-link v1 bundle fingerprint", () => {
    expect(
      identity.userIdentityBundleFingerprint({
        identityTrustDomain: "https://api.example.test/v1",
        userId: "11111111-1111-4111-8111-111111111111",
        signingPublicKey: new Uint8Array(2592).fill(1),
        encapsulationPublicKey: new Uint8Array(1568).fill(2),
      }).fingerprint,
    ).toBe("8d33d788d5c4f3d595c29426201bbf2975331be28c1ada9c29f80be24f21a578");
  });

  test("createIdentityClient draws and wipes host entropy by default", () => {
    const sent: Uint8Array[] = [];
    const safeIdentity = createIdentityClient({
      coreVersion: transport.coreVersion,
      dispatch(requestBytes) {
        const envelope = fromBinary(RpcRequestSchema, requestBytes);
        sent.push(
          fromBinary(
            CreateSeedPhraseRequestSchema,
            envelope.payload,
          ).entropy.slice(),
        );
        return transport.dispatch(requestBytes);
      },
    });
    const getRandomValues = spyOn(crypto, "getRandomValues");
    let seedPhrase: string;
    let draws: unknown[];
    try {
      seedPhrase = safeIdentity.createSeedPhrase().seedPhrase;
      draws = getRandomValues.mock.calls.map(([array]) => array);
    } finally {
      getRandomValues.mockRestore();
    }
    expect(seedPhrase.split(" ")).toHaveLength(24);
    const [entropySent] = sent;
    if (sent.length !== 1 || !entropySent) {
      throw new Error("expected one request");
    }
    expect(entropySent).toHaveLength(32);
    expect(entropySent).not.toEqual(new Uint8Array(32));
    expect(identity.createSeedPhrase({ entropy: entropySent }).seedPhrase).toBe(
      seedPhrase,
    );
    // The one buffer drawn was sent, then wiped.
    expect(draws).toEqual([new Uint8Array(32)]);
    expect(safeIdentity.createSeedPhrase().seedPhrase).not.toBe(seedPhrase);

    // Explicit entropy is used as given and left to its owner.
    const entropy = new Uint8Array(32).fill(0xff);
    expect(safeIdentity.createSeedPhrase({ entropy }).seedPhrase).toBe(
      ALL_ONES_PHRASE,
    );
    expect(entropy).toEqual(new Uint8Array(32).fill(0xff));
  });

  test("generated IdentityServiceClient and createIdentityClient refuse lone surrogates in a bundle fingerprint", () => {
    const safeIdentity = createIdentityClient(transport);
    const bundle = {
      identityTrustDomain: "https://api.example.test",
      userId: "11111111-1111-4111-8111-111111111111",
      signingPublicKey: new Uint8Array(2592).fill(1),
      encapsulationPublicKey: new Uint8Array(1568).fill(2),
    };
    // Without the generated `[(require_well_formed) = true]` guard, raw
    // Protobuf UTF-8 encoding writes both as U+FFFD: one colliding fingerprint.
    const rawFingerprint = (userId: string) =>
      callCoreRpc(
        transport,
        "tearleads.core.v1.IdentityService/UserIdentityBundleFingerprint",
        UserIdentityBundleFingerprintRequestSchema,
        UserIdentityBundleFingerprintResponseSchema,
        { ...bundle, userId },
      ).fingerprint;
    expect(rawFingerprint("user-\ud800")).toBe(rawFingerprint("user-\ufffd"));

    for (const client of [identity, safeIdentity]) {
      for (const changed of [
        { ...bundle, userId: "user-\ud800" },
        { ...bundle, userId: "\udc00user" },
        { ...bundle, identityTrustDomain: "https://api.example.test/\ud83d" },
      ]) {
        const error = coreError(() =>
          client.userIdentityBundleFingerprint(changed),
        );
        expect(error.code).toBe(ErrorCode.INVALID_ARGUMENT);
        expect(error.message).toContain("well-formed Unicode");
      }
      // Paired surrogates and U+FFFD itself are well-formed.
      expect(
        client.userIdentityBundleFingerprint({
          ...bundle,
          userId: "user-😀\ufffd",
        }).fingerprint,
      ).toMatch(/^[0-9a-f]{64}$/);
    }
  });

  test("createIdentityClient refuses an unset or unknown seed phrase status", () => {
    // An empty payload decodes to the unset status; `08 63` is status 99.
    for (const payload of [new Uint8Array(), Uint8Array.of(0x08, 0x63)]) {
      const damaged = createIdentityClient({
        coreVersion: () => "0.0.0-test",
        dispatch: () =>
          toBinary(
            RpcResponseSchema,
            create(RpcResponseSchema, {
              result: { case: "payload", value: payload },
            }),
          ),
      });
      for (const read of [
        () => damaged.validateSeedPhrase({ seedPhrase: ALL_ONES_PHRASE }),
        () => damaged.deriveIdentityKeyPairs({ seedPhrase: ALL_ONES_PHRASE }),
      ]) {
        const error = coreError(read);
        expect(error.code).toBe(ErrorCode.INTERNAL);
        expect(error.message).toContain("unknown status");
      }
    }
  });

  test("createIdentityClient refuses key pairs that disagree with the status", () => {
    const keyPairs = {
      signingPublicKey: new Uint8Array(2592),
      signingSecretKey: new Uint8Array(4896).fill(7),
      encapsulationPublicKey: new Uint8Array(1568),
      encapsulationSecretKey: new Uint8Array(3168).fill(7),
    };
    const faultyIdentity = (
      response: Parameters<
        typeof create<typeof DeriveIdentityKeyPairsResponseSchema>
      >[1],
    ) =>
      createIdentityClient({
        coreVersion: () => "0.0.0-test",
        dispatch: () =>
          toBinary(
            RpcResponseSchema,
            create(RpcResponseSchema, {
              result: {
                case: "payload",
                value: toBinary(
                  DeriveIdentityKeyPairsResponseSchema,
                  create(DeriveIdentityKeyPairsResponseSchema, response),
                ),
              },
            }),
          ),
      });

    for (const response of [
      // Keys or a phrase without a VALID status.
      {
        status: SeedPhraseStatus.INVALID_CHECKSUM,
        seedPhrase: ALL_ONES_PHRASE,
        keyPairs,
      },
      { status: SeedPhraseStatus.UNKNOWN_WORD, keyPairs },
      { status: SeedPhraseStatus.WRONG_WORD_COUNT, seedPhrase: "zoo" },
      // A VALID status without the phrase or without the keys.
      { status: SeedPhraseStatus.VALID, keyPairs },
      { status: SeedPhraseStatus.VALID, seedPhrase: ALL_ONES_PHRASE },
    ]) {
      const error = coreError(() =>
        faultyIdentity(response).deriveIdentityKeyPairs({
          seedPhrase: ALL_ONES_PHRASE,
        }),
      );
      expect(error.code).toBe(ErrorCode.INTERNAL);
      expect(error.message).toContain("disagree with its status");
    }

    expect(
      faultyIdentity({
        status: SeedPhraseStatus.VALID,
        seedPhrase: ALL_ONES_PHRASE,
        keyPairs,
      }).deriveIdentityKeyPairs({ seedPhrase: ALL_ONES_PHRASE }).keyPairs
        ?.signingSecretKey,
    ).toEqual(new Uint8Array(4896).fill(7));
    expect(
      faultyIdentity({
        status: SeedPhraseStatus.INVALID_CHECKSUM,
      }).deriveIdentityKeyPairs({ seedPhrase: ALL_ONES_PHRASE }).keyPairs,
    ).toBeUndefined();
  });
});
