import { beforeAll, describe, expect, test } from "bun:test";
import { loadLocalWasmTransport } from "./bunLoader";
import {
  createDocumentKeyingServiceClient,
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

  test("an accepted artifact is answered with its digest", () => {
    const document = createDocumentKeyingServiceClient(transport);
    const { outcome } = document.contentRecordNonceDomainHash({
      domain: artifact(nonceDomain),
    });
    // What `@tearleads/crypto` computed for this domain before the core did.
    expect(outcome.case === "digest" ? hex(outcome.value) : outcome.case).toBe(
      "3525525510c4eee473e4a72bd25b1842d23731d918fff60185e8d3df36feaf4e",
    );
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
