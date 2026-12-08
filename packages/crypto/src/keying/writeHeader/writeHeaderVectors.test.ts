import { spyOn, test } from "bun:test";
import { toFingerprint } from "../../primitives/fingerprint";
import { pqcClient } from "../../primitives/pqcClient";
import { signatureOf } from "../../principalState/principalStateVectors.testFixtures";
import {
  generateSigningSeedAndKeyPair,
  ML_DSA87_PUBLIC_KEY_BYTES,
  ML_DSA87_SIGNATURE_BYTES,
} from "../../signing/generateKeyPair";
import {
  hash,
  ORGANIZATION,
} from "../containerAccess/containerAccessVectors.testFixtures";
import { encodeDomainPayload } from "../core/canonical";
import { fieldProbeCases } from "../core/keyingVectorProbes.testFixtures";
import {
  expectKeyingVectorFile,
  type KeyingVectorCase,
} from "../core/keyingVectors.testFixtures";
import {
  DOCUMENT,
  FIRST,
  type Scene,
} from "../documentAccess/documentAccessVectors.testFixtures";
import {
  computeContentRecordNonceDomainHash,
  computeWriteHeaderHash,
  signWriteHeader,
  verifyWriteHeader,
} from "./writeHeader";
import { writeHeaderEvidence } from "./writeHeaderEvidence";
import type {
  ContentRecordNonceDomain,
  UnsignedWriteHeader,
  VerifyWriteHeaderInput,
  WriteHeader,
} from "./writeHeaderTypes";
import { SCENES } from "./writeHeaderVectorBlobScenes.testFixtures";
import {
  BLOB_HEADER,
  LINKED,
  TARGET_HASH,
} from "./writeHeaderVectorScenes.testFixtures";

const SIGNING = "writeHeaderSigningInput";
const HASH = "computeWriteHeaderHash";
const VERIFY = "verifyWriteHeader";

/** Every byte of the writer's public key: the vectors hold only this. */
const KEY_FILL = 11;
const WRITER_PUBLIC_KEY = new Uint8Array(ML_DSA87_PUBLIC_KEY_BYTES).fill(
  KEY_FILL,
);
const SIGNATURE = signatureOf(ML_DSA87_SIGNATURE_BYTES);
const signing = generateSigningSeedAndKeyPair();

const domainOf = ({
  organizationId,
  objectKind,
  objectId,
  contentKeyEpoch,
  encryptionSuite,
  contentRecordId,
}: Scene): Scene => ({
  version: 1,
  organizationId,
  objectKind,
  objectId,
  contentKeyEpoch,
  encryptionSuite,
  contentRecordId,
});

/** An unsigned header of `fields`, whose nonce domain hash is its own. */
async function unsignedOf(fields: Scene = {}): Promise<Scene> {
  const header: Scene = {
    version: 1,
    dependencyManifestHashes: [FIRST.manifestHash],
    organizationId: ORGANIZATION,
    objectKind: "document",
    objectId: DOCUMENT,
    accessManifestHash: LINKED.manifestHash,
    contentKeyEpoch: 1,
    targetHash: TARGET_HASH,
    encryptionSuite: "aes-256-gcm-hkdf-sha256-record-key",
    contentRecordId: "11111111-1111-4111-8111-111111111111",
    metadataHash: hash("e1"),
    ciphertextHash: hash("e2"),
    writerUserId: "alice",
    writerDeviceId: "device-1",
    writerKeyFingerprint: await toFingerprint(WRITER_PUBLIC_KEY),
    signedAt: "2026-04-25T12:00:00.000Z",
    ...fields,
  };
  // A header whose own fields no domain can be read from keeps a hash that
  // is none: its verifier refuses it before it reads the hash.
  const nonceDomainHash = await computeContentRecordNonceDomainHash(
    domainOf(header) as unknown as ContentRecordNonceDomain,
  ).catch(() => hash("0d"));
  return { nonceDomainHash, ...header, ...fields };
}

/**
 * Runs `run` with every ML-DSA-87 signature said to verify, or said not to.
 */
async function withSignaturesSaidTo<T>(
  valid: boolean,
  run: () => Promise<T>,
): Promise<T> {
  const seam = spyOn(pqcClient, "mlDsa87Verify").mockImplementation(() => ({
    $typeName: "tearleads.core.v1.MlDsa87VerifyResponse",
    valid,
  }));
  try {
    return await run();
  } finally {
    seam.mockRestore();
  }
}

async function structuralCases(): Promise<KeyingVectorCase[]> {
  const unsigned = await unsignedOf();
  const signed = { ...unsigned, signature: "c2lnbmF0dXJl" };
  const blob = await unsignedOf(BLOB_HEADER);
  const named: readonly (readonly [string, string, unknown])[] = [
    [SIGNING, "a header", unsigned],
    [SIGNING, "a blob header", blob],
    [
      SIGNING,
      "a header with its keys in another order",
      Object.fromEntries(Object.entries(unsigned).reverse()),
    ],
    [
      SIGNING,
      "a header of another nonce domain",
      { ...unsigned, nonceDomainHash: hash("00") },
    ],
    [SIGNING, "a header with a signature", signed],
    [
      SIGNING,
      "a header that cites nothing",
      { ...unsigned, dependencyManifestHashes: [] },
    ],
    [
      SIGNING,
      "a header with citations out of order",
      { ...unsigned, dependencyManifestHashes: [hash("b2"), hash("b1")] },
    ],
    [
      SIGNING,
      "a header with a repeated citation and a bad kind",
      {
        ...unsigned,
        dependencyManifestHashes: [hash("b1"), hash("b1")],
        objectKind: "x",
      },
    ],
    [
      SIGNING,
      "a header with a repeated citation and no organization",
      {
        ...unsigned,
        dependencyManifestHashes: [hash("b1"), hash("b1")],
        organizationId: "",
      },
    ],
    [
      SIGNING,
      "a header of another version and kind",
      { ...unsigned, version: 2, objectKind: "x" },
    ],
    [
      SIGNING,
      "a header with two ids with lone surrogates",
      { ...unsigned, writerUserId: "u\udc00", organizationId: "o\ud800" },
    ],
    [SIGNING, "nothing", undefined],
    [SIGNING, "null", null],
    [SIGNING, "an array", [unsigned]],
    [HASH, "a signed header", signed],
    [HASH, "a signed blob header", { ...blob, signature: "c2lnbmF0dXJl" }],
    [HASH, "an unsigned header", unsigned],
    [
      HASH,
      "a signed header of another nonce domain",
      { ...signed, nonceDomainHash: hash("00") },
    ],
    [HASH, "a signed header with an extra key", { ...signed, extra: 1 }],
    [
      HASH,
      "a bad kind and no signature",
      { ...signed, objectKind: "x", signature: 1 },
    ],
    [
      HASH,
      "a signed id with a lone surrogate",
      { ...signed, objectId: "o\ud800" },
    ],
    [
      HASH,
      "a signature with a lone surrogate",
      { ...signed, signature: "\ud800" },
    ],
    [HASH, "nothing", undefined],
  ];
  return [
    ...named.map(([op, name, header]) => ({
      name: `${op} of ${name}`,
      op,
      args: { header },
    })),
    ...fieldProbeCases(SIGNING, "header", unsigned),
    ...fieldProbeCases(HASH, "header", signed),
  ];
}

async function verifyCases(): Promise<KeyingVectorCase[]> {
  return Promise.all(
    SCENES.map(async ([name, { header, rest, signatures }]) => {
      const signed = {
        ...(await unsignedOf(header)),
        signature: SIGNATURE,
        ...header,
      };
      const input = { ...rest, header: signed };
      return {
        name: `${VERIFY} of ${name}`,
        op: VERIFY,
        args: {
          input,
          writerPublicKeyFill: KEY_FILL,
          signatures,
          crossing: writeHeaderEvidence(
            input as unknown as VerifyWriteHeaderInput,
          ),
        },
      };
    }),
  );
}

test("write headers answer as their recorded vectors say", async () => {
  await expectKeyingVectorFile(
    "document/write_header.jsonl",
    [
      "signWriteHeader (what it signs), computeWriteHeaderHash, and",
      "verifyWriteHeader. For the last, `input` is what the verifier is handed",
      "beside a public key whose every byte is `writerPublicKeyFill`, and",
      "`crossing` what of it the core reads beside the header. Every signature",
      "is said to verify where `signatures` is true, and not to where it is",
      "false.",
      "Recorded from packages/crypto/src/keying/writeHeader at 0d6fcddae,",
      "before the core replaced it, under Bun 1.4.3.",
    ],
    [...(await structuralCases()), ...(await verifyCases())],
    {
      // What a header is signed over: its normalized fields and their frame.
      [SIGNING]: async (args: { header: UnsignedWriteHeader }) => {
        const { signature: _, ...header } = await signWriteHeader(
          args.header,
          signing.signingPrivateKey,
        );
        const frame = encodeDomainPayload(
          "tearleads.keying.write-header-signing",
          header,
        );
        return { header, frame: new TextDecoder().decode(frame) };
      },
      [HASH]: (args: { header: WriteHeader }) =>
        computeWriteHeaderHash(args.header),
      [VERIFY]: (args: {
        input: Omit<VerifyWriteHeaderInput, "writerPublicKey">;
        signatures: boolean;
      }) =>
        withSignaturesSaidTo(args.signatures, async () => {
          const result = await verifyWriteHeader({
            ...args.input,
            writerPublicKey: WRITER_PUBLIC_KEY,
          });
          if (!result.ok) throw result.error;
          return { ...result.value };
        }),
    },
    { ignoreCrossing: true },
  );
});
