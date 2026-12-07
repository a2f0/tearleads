import { test } from "bun:test";
import { bytesToBase64 } from "@tearleads/encoding";
import {
  isCanonicalBase64OfLength,
  isCanonicalSignedAt,
} from "@tearleads/validators/util";
import { decodeCanonicalBase64 } from "../../primitives/canonicalBase64";
import { bytesToHex } from "../../primitives/hex";
import { decodeCanonicalSignature } from "../../signing/verify";
import { TIMESTAMPS } from "./keyingVectorProbes.testFixtures";
import {
  expectKeyingVectorFile,
  type KeyingVectorCase,
  type KeyingVectorOperations,
} from "./keyingVectors.testFixtures";

/*
 * The encodings a keying verifier in `@tearleads/core` reads bytes and
 * moments from, recorded from the TypeScript they mirror: canonical base64
 * (`keying/base64.rs`), signatures (`keying/obligation.rs`), and signed
 * timestamps (`keying/signed_at.rs`).
 */

const SIGNATURE_BYTES = 4627;
const signature = new Uint8Array(SIGNATURE_BYTES).map(
  (_, index) => index % 251,
);
const signatureText = bytesToBase64(signature);

/** Base64 texts: canonical ones, and each way a text can fail to be. */
const BASE64: readonly (readonly [string, number | undefined])[] = [
  ["", 0],
  ["", undefined],
  ["Zg==", 1],
  ["Zm8=", 2],
  ["Zm9v", 3],
  ["Zm9vYg==", 4],
  ["Zm9vYmFy", undefined],
  ["+/++", 3],
  ["Zm9v", 2],
  ["Zm8=", 3],
  ["Zg", 1],
  ["Zg=", 1],
  ["Zg===", 1],
  ["Zh==", 1],
  ["Zm9=", 2],
  ["Zm 9v", 3],
  ["Zm9v\n", 3],
  [" Zm9v", undefined],
  ["Zm9v====", 3],
  ["=m9v", 3],
  ["Zm=v", 3],
  ["Zm9v-_8=", undefined],
  ["Zg==Zg==", 2],
  ["Zm9\u00e9", 3],
];

const SIGNATURES: readonly (readonly [string, string])[] = [
  ["a signature", signatureText],
  ["a signature with spare bits set", signatureText.replace(/.==$/, "/==")],
  ["a signature without padding", signatureText.replace(/=+$/, "")],
  ["a signature behind a space", ` ${signatureText}`],
  ["a signature and four more characters", `${signatureText}AAAA`],
  ["a signature one group short", signatureText.slice(4)],
  ["nothing", ""],
];

const cases: KeyingVectorCase[] = [
  ...BASE64.flatMap(([text, bytes], index) => [
    {
      name: `decodeCanonicalBase64 of text ${index}`,
      op: "decodeCanonicalBase64",
      args: { text, ...(bytes === undefined ? {} : { bytes }) },
    },
    {
      name: `isCanonicalBase64OfLength of text ${index}`,
      op: "isCanonicalBase64OfLength",
      args: { text, bytes: bytes ?? 3 },
    },
  ]),
  ...SIGNATURES.map(([name, text]) => ({
    name: `decodeCanonicalSignature of ${name}`,
    op: "decodeCanonicalSignature",
    args: { text },
  })),
  ...TIMESTAMPS.map((text) => ({
    name: `isCanonicalSignedAt of ${JSON.stringify(text)}`,
    op: "isCanonicalSignedAt",
    args: { text },
  })),
];

const operations: KeyingVectorOperations = {
  decodeCanonicalBase64: (args: { text: string; bytes?: number }) => {
    try {
      return bytesToHex(
        decodeCanonicalBase64({
          value: args.text,
          label: "text",
          expectedBytes: args.bytes,
          onError: (message) => {
            throw new Error(message);
          },
        }),
      );
    } catch {
      return null;
    }
  },
  isCanonicalBase64OfLength: (args: { text: string; bytes: number }) =>
    isCanonicalBase64OfLength(args.text, args.bytes),
  decodeCanonicalSignature: (args: { text: string }) => {
    const bytes = decodeCanonicalSignature(args.text);
    return bytes ? bytesToHex(bytes) : null;
  },
  isCanonicalSignedAt: (args: { text: string }) =>
    isCanonicalSignedAt(args.text),
};

test("base64 and timestamps answer as their recorded vectors say", async () => {
  await expectKeyingVectorFile(
    "foundation/encodings.jsonl",
    [
      "Canonical base64, signatures, and signed timestamps.",
      "Recorded from packages/crypto/src under Bun 1.4.3.",
    ],
    cases,
    operations,
  );
});
