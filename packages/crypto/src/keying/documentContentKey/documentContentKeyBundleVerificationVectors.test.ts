import { test } from "bun:test";
import { base64ToBytes } from "@tearleads/encoding";
import { expectKeyingVectorFile } from "../core/keyingVectors.testFixtures";
import { verifyDocumentContentKeyBundle } from "./documentContentKeyBundle";
import { verifyCases } from "./documentContentKeyBundleVerificationCases.testFixtures";
import {
  VERIFY_BUNDLE,
  type VerifyArgs,
} from "./documentContentKeyBundleVerificationVectors.testFixtures";

test("the bundle verifier answers as its recorded vectors say", async () => {
  await expectKeyingVectorFile(
    "document/content_key_bundle_verification.jsonl",
    [
      "verifyDocumentContentKeyBundle. A vector's `signatureHolds` is not an",
      "argument of the verifier: it says what checking the bundle's signature",
      "under `signerPublicKey` answers, for a replay that checks none. Recorded",
      "from packages/crypto/src/keying/documentContentKey at 30a318fc7, before",
      "the core replaced it, under Bun 1.4.3.",
    ],
    await verifyCases(),
    {
      [VERIFY_BUNDLE]: async (args: VerifyArgs) => {
        const result = await verifyDocumentContentKeyBundle({
          ...args.expected,
          bundle: args.bundle,
          signerPublicKey: base64ToBytes(args.signerPublicKey),
          predecessorBridge: args.predecessorBridge,
          requireSealedKeyring: args.requireSealedKeyring,
          sealedKeyring: args.sealedKeyring,
        });
        if (!result.ok) {
          throw result.error;
        }
        return {
          bundle: result.value.bundle,
          bundleHash: result.value.bundleHash,
        };
      },
    },
  );
});
