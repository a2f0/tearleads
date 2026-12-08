import { spyOn, test } from "bun:test";
import { toFingerprint } from "../../primitives/fingerprint";
import { pqcClient } from "../../primitives/pqcClient";
import { signatureOf } from "../../principalState/principalStateVectors.testFixtures";
import {
  ML_DSA87_PUBLIC_KEY_BYTES,
  ML_DSA87_SIGNATURE_BYTES,
} from "../../signing/generateKeyPair";
import { verifyHistorySignature } from "../../signing/verifiedHistorySignature";
import { computeAccessEventBodyHash } from "../access/accessEvent";
import {
  hash,
  ORGANIZATION,
} from "../containerAccess/containerAccessVectors.testFixtures";
import type { KeyingCanonicalJson } from "../core/canonicalJsonTypes";
import {
  expectKeyingVectorFile,
  type KeyingVectorCase,
} from "../core/keyingVectors.testFixtures";
import {
  verifyAttachmentBindingEvent,
  verifyAttachmentDetachEvent,
} from "./attachmentAccessEvent";
import type {
  VerifyAttachmentBindingEventInput,
  VerifyAttachmentDetachEventInput,
} from "./attachmentAccessTypes";
import { attachmentEventEvidence } from "./documentAccessEvidence";
import { FIRST } from "./documentAccessVectors.testFixtures";
import {
  BIND,
  DETACH,
  LINKED,
  SCENES,
} from "./documentAttachmentVectorScenes.testFixtures";

/** Every byte of the signer's public key: the vectors hold only this. */
const KEY_FILL = 7;
const SIGNER_PUBLIC_KEY = new Uint8Array(ML_DSA87_PUBLIC_KEY_BYTES).fill(
  KEY_FILL,
);
const SIGNATURE = signatureOf(ML_DSA87_SIGNATURE_BYTES);

/**
 * Runs `run` with every ML-DSA-87 signature said to verify, or said not to.
 * No signature is remembered from one run to the next.
 */
async function withSignaturesSaidTo<T>(
  valid: boolean,
  run: () => Promise<T>,
): Promise<T> {
  const single = spyOn(pqcClient, "mlDsa87Verify").mockImplementation(() => ({
    $typeName: "tearleads.core.v1.MlDsa87VerifyResponse",
    valid,
  }));
  const batch = spyOn(pqcClient, "mlDsa87VerifyBatch").mockImplementation(
    (request) => ({
      $typeName: "tearleads.core.v1.MlDsa87VerifyBatchResponse",
      allValid: valid,
      results: (request?.items ?? []).map(() => valid),
    }),
  );
  verifyHistorySignature.clear();
  try {
    return await run();
  } finally {
    single.mockRestore();
    batch.mockRestore();
    verifyHistorySignature.clear();
  }
}

async function caseOf([
  op,
  name,
  { body, event, rest, signatures },
]: (typeof SCENES)[number]): Promise<KeyingVectorCase> {
  const { replace } = event;
  const signed =
    "replace" in event
      ? replace
      : {
          version: 1,
          eventId: "event-1",
          eventType: op === BIND ? "attachment.bind" : "attachment.detach",
          objectKind: "blob",
          objectId: "blob-1",
          organizationId: ORGANIZATION,
          previousManifestHash: null,
          dependencyManifestHashes: [
            LINKED.manifestHash,
            FIRST.manifestHash,
          ].sort(),
          bodyHash: await computeAccessEventBodyHash(
            (body ?? {}) as KeyingCanonicalJson,
          ).catch(() => hash("b0")),
          signerUserId: "alice",
          signerDeviceId: "device-1",
          signerKeyFingerprint: await toFingerprint(SIGNER_PUBLIC_KEY),
          signedAt: "2026-04-25T12:00:00.000Z",
          signature: SIGNATURE,
          ...event,
        };
  const input = { ...rest, body, event: signed };
  return {
    name: `${op} of ${name}`,
    op,
    args: {
      input,
      signerPublicKeyFill: KEY_FILL,
      signatures,
      crossing: attachmentEventEvidence(
        op === BIND ? "attachment.bind" : "attachment.detach",
        input as unknown as VerifyAttachmentBindingEventInput,
      ),
    },
  };
}

interface Arguments<Input> {
  readonly input: Omit<Input, "signerPublicKey">;
  readonly signatures: boolean;
}

test("attachment events answer as their recorded vectors say", async () => {
  await expectKeyingVectorFile(
    "document/document_attachment_event.jsonl",
    [
      "verifyAttachmentBindingEvent and verifyAttachmentDetachEvent. `input` is",
      "what the verifier is handed, beside a public key whose every byte is",
      "`signerPublicKeyFill`, and `crossing` what of it the core reads beside",
      "the event and its body. Every signature is said to verify where",
      "`signatures` is true, and not to where it is false.",
      "Recorded from packages/crypto/src/keying/documentAccess at c03bd462e,",
      "before the core replaced it, under Bun 1.4.3.",
    ],
    await Promise.all(SCENES.map(caseOf)),
    {
      [BIND]: (args: Arguments<VerifyAttachmentBindingEventInput>) =>
        withSignaturesSaidTo(args.signatures, async () => {
          const result = await verifyAttachmentBindingEvent({
            ...args.input,
            signerPublicKey: SIGNER_PUBLIC_KEY,
          });
          if (!result.ok) throw result.error;
          return { ...result.value };
        }),
      [DETACH]: (args: Arguments<VerifyAttachmentDetachEventInput>) =>
        withSignaturesSaidTo(args.signatures, async () => {
          const result = await verifyAttachmentDetachEvent({
            ...args.input,
            signerPublicKey: SIGNER_PUBLIC_KEY,
          });
          if (!result.ok) throw result.error;
          return { ...result.value };
        }),
    },
    { ignoreCrossing: true },
  );
});
