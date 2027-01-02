import { beforeAll, describe, expect, test } from "bun:test";
import { loadLocalWasmTransport } from "./bunLoader";
import {
  createContainerKeyingServiceClient,
  createDocumentKeyingServiceClient,
  createPrincipalKeyingServiceClient,
  createUserDeviceStateServiceClient,
  ErrorCode,
  JsValueKind,
  KeyingErrorKind,
  KeyingVerificationCode,
  TearleadsCoreError,
} from "./index";
import type { CoreWasmTransport } from "./transport";

function hex(bytes: Uint8Array): string {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join(
    "",
  );
}

/** An artifact whose JSON text says all of it. */
function artifact(value: unknown) {
  return { json: JSON.stringify(value), notes: [] };
}

describe("Generated keying service clients over Rust WASM", () => {
  let transport: CoreWasmTransport;

  beforeAll(async () => {
    transport = await loadLocalWasmTransport();
  });

  const nonceDomain = {
    version: 1,
    organizationId: "organization-1",
    objectKind: "document",
    objectId: "document-1",
    contentKeyEpoch: 3,
    encryptionSuite: "aes-256-gcm-hkdf-sha256-record-key",
    contentRecordId: "123e4567-e89b-42d3-a456-426614174000",
  };

  test("each service answers an accepted artifact with its digest", () => {
    const hash = "ab".repeat(32);
    const digests = [
      createDocumentKeyingServiceClient(transport).contentRecordNonceDomainHash(
        { domain: artifact(nonceDomain) },
      ),
      createContainerKeyingServiceClient(transport).containerKekPartHash({
        part: {
          case: "keyEpoch",
          value: artifact({
            id: "tearleads.container-kek.v2.sha256:3de56ccbf741fef5f9e94fcf4b1df4b319b26df92953e1fac639468dae162b48",
            containerId: "container-root",
            keyEpoch: 1,
            accessManifestHash: "a1".repeat(32),
            parentContainerKeyEpochId: null,
            createdByEventHash: "e1".repeat(32),
            createdByManifestHash: "a1".repeat(32),
          }),
        },
      }),
      createPrincipalKeyingServiceClient(transport).principalHistoryIndexLeaf({
        state: artifact({
          principalType: "group",
          principalId: "group-1",
          version: 7,
          keyEpoch: 2,
          keyFingerprint: hash,
          stateHash: "cd".repeat(32),
          signature: "c2lnbmF0dXJl",
        }),
      }),
      createUserDeviceStateServiceClient(transport).devicePairingCommitment({
        pairing: artifact({
          pairingId: "pairing-1",
          deviceId: "123e4567-e89b-42d3-a456-426614174000",
          signingPublicKey: "c2lnbmluZw==",
          encapsulationPublicKey: "ZW5jYXBzdWxhdGlvbg==",
        }),
      }),
    ].map(({ outcome }) =>
      outcome.case === "digest" ? hex(outcome.value) : outcome.case,
    );
    // What `@tearleads/crypto` computed for these before the core did.
    expect(digests).toEqual([
      "3525525510c4eee473e4a72bd25b1842d23731d918fff60185e8d3df36feaf4e",
      "6b937404997f8cb77c6bbe3d2e533c53c542831f543168bbd677ac8b419bdaa7",
      "745f5076aae5e66034268bdd7b306492321c1da9d3918cf31fe3567ffc6659d1",
      "e775a688366223dfc97060a56c0f16198fda37720d9a9b2f0af98776a136c85a",
    ]);
  });

  test("a refusal is an answer that names its error, code, and message", () => {
    const document = createDocumentKeyingServiceClient(transport);
    const { outcome } = document.contentRecordNonceDomainHash({
      domain: artifact({ ...nonceDomain, objectKind: "folder" }),
    });
    expect(outcome.case).toBe("refusal");
    expect(outcome.value).toMatchObject({
      kind: KeyingErrorKind.VERIFICATION,
      code: KeyingVerificationCode.INVALID_DOMAIN,
      policyCode: 0,
      message: "content record nonce domain.objectKind is unsupported",
    });
  });

  test("a note makes a stand-in read as the value it was", () => {
    const document = createDocumentKeyingServiceClient(transport);
    const standIn = { ...nonceDomain, organizationId: "o\ufffd" };
    const read = (
      notes: { path: string[]; kind: JsValueKind; utf16?: Uint8Array }[],
    ) =>
      document.contentRecordNonceDomainHash({
        domain: { json: JSON.stringify(standIn), notes },
      }).outcome;
    // The text alone is an id with a replacement character, which hashes.
    expect(read([]).case).toBe("digest");
    // With the note it is the id it stands for: "o" and a lone surrogate.
    const noted = read([
      {
        path: ["organizationId"],
        kind: JsValueKind.ILL_FORMED_STRING,
        utf16: Uint8Array.of(0, 0x6f, 0xd8, 0),
      },
    ]);
    expect(noted.value).toMatchObject({
      code: KeyingVerificationCode.INVALID_SHAPE,
      message: "payload.payload.organizationId must be well-formed Unicode",
    });
  });

  test("a request that is not well-formed is an RPC error, not a refusal", () => {
    const document = createDocumentKeyingServiceClient(transport);
    const malformed = [
      {},
      { domain: { json: "{", notes: [] } },
      {
        domain: {
          json: "{}",
          notes: [{ path: ["nowhere"], kind: JsValueKind.UNDEFINED }],
        },
      },
    ];
    for (const request of malformed) {
      let thrown: unknown;
      try {
        document.contentRecordNonceDomainHash(request);
      } catch (error) {
        thrown = error;
      }
      expect(thrown).toBeInstanceOf(TearleadsCoreError);
      if (thrown instanceof TearleadsCoreError) {
        expect(thrown.code).toBe(ErrorCode.INVALID_ARGUMENT);
      }
    }
  });
});
