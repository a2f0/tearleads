import { bytesToBase64 } from "@tearleads/encoding";
import { hexToBytes } from "../../primitives/hex";
import { sign } from "../../signing/sign";
import { verifyHistorySignature } from "../../signing/verifiedHistorySignature";
import { encodeArtifactJson } from "../core/artifactJson";
import {
  computeKeyingDomainHash,
  normalizeCanonicalJsonValue,
} from "../core/canonical";
import type { KeyingCanonicalJson } from "../core/canonicalJsonTypes";
import { containerKeyingClient } from "../core/containerKeyingClient";
import { digestHex, settleKeyingOutcome } from "../core/coreKeying";
import { throwCoreRefusal } from "../core/coreRefusal";
import { runVerifier } from "../core/shared";
import type { KeyingVerificationResult } from "../core/verificationError";
import type {
  AccessEvent,
  UnsignedAccessEvent,
  VerifiedAccessEvent,
  VerifyAccessEventInput,
} from "./accessEventTypes";
import { makeVerifiedAccessEvent } from "./accessEventTypes";
import {
  encodeIfItFits,
  fitTogether,
  hashHex,
  listArtifactBound,
  required,
  unsignedEventFromValue,
} from "./accessWire";

export {
  computeAccessManifestHash,
  verifyAccessManifest,
} from "./accessManifest";
export {
  normalizeReferencedPrincipalHead,
  normalizeReferencedPrincipalHeads,
  referencedPrincipalKey,
} from "./referencedPrincipalHead";

/*
 * Access events are normalized, hashed, and verified by `@tearleads/core`.
 * What stays here is what the core does not do: signing with a private key,
 * and checking the signature the core names as an obligation.
 */

/**
 * An event is a record of ids and hashes and one list, of the manifests it
 * depends on, that no `@tearleads/validators` limit caps: its bound is the
 * longest any keying request carries.
 */
const EVENT_BOUND = listArtifactBound("access event");

/**
 * An event is accepted only on a signature under its signer's key. The core
 * names that signature as its one obligation; an acceptance that named none,
 * or one under another key, is a fault in the core and never an acceptance.
 */
function assertSignatureChecked(
  obligations: readonly { readonly publicKey: Uint8Array }[],
  signerPublicKey: Uint8Array,
): void {
  const [obligation] = obligations;
  let sameKey =
    obligations.length === 1 &&
    obligation?.publicKey.length === signerPublicKey.length;
  for (let index = 0; sameKey && index < signerPublicKey.length; index += 1) {
    sameKey = obligation?.publicKey[index] === signerPublicKey[index];
  }
  if (!sameKey) {
    throw new Error(
      "@tearleads/core accepted an access event without its signer's signature",
    );
  }
}

export async function computeAccessEventBodyHash(
  body: KeyingCanonicalJson,
): Promise<string> {
  return computeKeyingDomainHash("tearleads.keying.access-event-body", body);
}

/**
 * Signs an event: `@tearleads/core` normalizes it and answers with the bytes
 * its signature covers, in one call, and the private key signs them here.
 */
export async function signAccessEvent(
  event: UnsignedAccessEvent,
  signingPrivateKey: Uint8Array,
): Promise<AccessEvent> {
  const { outcome } = containerKeyingClient.accessEventSigningInput({
    event: encodeArtifactJson(event, EVENT_BOUND),
  });
  if (outcome.case !== "value") {
    return throwCoreRefusal(outcome.value);
  }
  const signature = sign(outcome.value.signingBytes, signingPrivateKey);
  return {
    ...unsignedEventFromValue(required(outcome.value.event)),
    signature: bytesToBase64(signature),
  };
}

/**
 * The hash an access manifest commits to as its `eventHash`: the event is
 * normalized and hashed by `@tearleads/core`, in one call.
 */
export async function computeAccessEventHash(
  event: AccessEvent,
): Promise<string> {
  const { outcome } = containerKeyingClient.accessEventHash({
    event: encodeArtifactJson(event, EVENT_BOUND),
  });
  return digestHex(outcome);
}

/**
 * Verifies a signed event and its body. The body is checked to be canonical
 * JSON here, as the first step always was; `@tearleads/core` then checks the
 * event's structure, its body hash, and its signer's fingerprint in one call,
 * and names the signature as an obligation, which is checked here through
 * the signature history before the event is accepted.
 *
 * A body too long to cross whole crosses as its hash, computed in pieces.
 */
export async function verifySignedAccessEvent({
  body,
  event,
  signerPublicKey,
}: VerifyAccessEventInput): Promise<
  KeyingVerificationResult<VerifiedAccessEvent>
> {
  return runVerifier(async () => {
    const normalizedBody = normalizeCanonicalJsonValue(
      body,
      "access event body",
    );
    const eventArtifact = encodeArtifactJson(event, EVENT_BOUND);
    const wholeBody = encodeIfItFits(normalizedBody);
    const bodyArtifact =
      wholeBody && fitTogether(eventArtifact, wholeBody) ? wholeBody : null;
    const response = containerKeyingClient.verifyAccessEvent({
      event: eventArtifact,
      bodySource: bodyArtifact
        ? { case: "body", value: bodyArtifact }
        : {
            case: "bodyHash",
            value: hexToBytes(await computeAccessEventBodyHash(normalizedBody)),
          },
      signerPublicKey: new Uint8Array(signerPublicKey),
    });
    const settled = await settleKeyingOutcome(
      response.obligations,
      response.outcome,
      verifyHistorySignature.acceptedPrefixLength,
    );
    const verified = required(settled);
    assertSignatureChecked(response.obligations, signerPublicKey);
    const value = required(verified.event);
    return makeVerifiedAccessEvent({
      event: { ...unsignedEventFromValue(value), signature: value.signature },
      body: normalizedBody,
      eventHash: hashHex(verified.eventHash),
    });
  });
}
