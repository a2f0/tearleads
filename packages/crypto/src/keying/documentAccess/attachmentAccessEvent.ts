import { verifyHistorySignature } from "../../signing/verifiedHistorySignature";
import { UNSIGNED_EVENT } from "../access/accessEvent";
import { makeVerifiedAccessEvent } from "../access/accessEventTypes";
import {
  hashHex,
  listArtifactBound,
  required,
  unsignedEventFromValue,
} from "../access/accessWire";
import { encodeArtifactJson } from "../core/artifactJson";
import { normalizeCanonicalJsonValue } from "../core/canonical";
import type { KeyingCanonicalJson } from "../core/canonicalJsonTypes";
import {
  assertSignatureChecked,
  settleKeyingOutcome,
} from "../core/coreKeying";
import { documentKeyingClient } from "../core/documentKeyingClient";
import { runVerifier } from "../core/shared";
import type { KeyingVerificationResult } from "../core/verificationError";
import type {
  AttachmentAccessEventBody,
  VerifiedAttachmentBinding,
  VerifiedAttachmentDetach,
  VerifyAttachmentBindingEventInput,
  VerifyAttachmentDetachEventInput,
} from "./attachmentAccessTypes";
import {
  makeVerifiedAttachmentBinding,
  makeVerifiedAttachmentDetach,
} from "./attachmentAccessTypes";
import { attachmentEventEvidence } from "./documentAccessEvidence";
import {
  attachmentBody,
  attachmentBodyFromJson,
  BODY_BOUND,
  crossEvidence,
  pathArtifacts,
} from "./documentAccessWire";

/*
 * Attachment events are normalized and verified by `@tearleads/core`. What
 * stays here is what the core does not do: checking the signature it names
 * as an obligation, and answering whether the signer is a member of the
 * principals a container path cites.
 */

const EVENT_BOUND = listArtifactBound("access event");

/**
 * What an `attachment.bind` or `attachment.detach` event says it does, as
 * `@tearleads/core` normalizes it in one call.
 */
export function normalizeAttachmentAccessEventBody(
  value: KeyingCanonicalJson,
): AttachmentAccessEventBody {
  return attachmentBody(value);
}

type Input = VerifyAttachmentBindingEventInput &
  VerifyAttachmentDetachEventInput;

/**
 * Verifies an attachment event for the verifier of `kind`, as the core
 * decides it in one call: the body, the signed event over it, what the
 * caller expects, the document's link set, and the signer's access through
 * one of the document's containers. The core names the event's signature as
 * its one obligation, which is checked here through the signature history
 * before anything the core answered is read.
 */
async function verifyAttachmentEvent(
  kind: "attachment.bind" | "attachment.detach",
  input: Input,
) {
  const body = encodeArtifactJson(input.body, BODY_BOUND);
  const event = encodeArtifactJson(input.event, EVENT_BOUND);
  const [evidence, paths, pathHashes] = crossEvidence(
    (write) => {
      const {
        containers,
        chains,
        authorizingContainerPaths,
        pathHashes,
        principalPolicies,
        ...rest
      } = attachmentEventEvidence(kind, input, write);
      return [
        rest,
        ...pathArtifacts({
          containers,
          chains,
          authorizingContainerPaths,
          pathHashes,
          principalPolicies,
        }),
      ];
    },
    [body, event],
  );
  const response = documentKeyingClient.verifyAttachmentEvent({
    event,
    body,
    signerPublicKey: new Uint8Array(input.signerPublicKey),
    evidence,
    paths,
    pathHashes,
  });
  const settled = required(
    await settleKeyingOutcome(
      response.obligations,
      response.outcome,
      verifyHistorySignature.acceptedPrefixLength,
    ),
  );
  assertSignatureChecked(
    response.obligations,
    input.signerPublicKey,
    UNSIGNED_EVENT,
  );
  const verified = required(settled.event);
  const value = required(verified.event);
  const normalized = attachmentBodyFromJson(settled.body);
  return {
    body: normalized,
    event: makeVerifiedAccessEvent({
      event: { ...unsignedEventFromValue(value), signature: value.signature },
      body: normalizeCanonicalJsonValue(normalized, "access event body"),
      eventHash: hashHex(verified.eventHash),
    }),
  };
}

/** The attachment a bind or detach is about. */
function attachmentOf(body: AttachmentAccessEventBody) {
  return {
    bindingId: body.bindingId,
    blobId: body.blobId,
    documentId: body.documentId,
    slotId: body.slotId,
    documentManifestHash: body.documentManifestHash,
  };
}

export async function verifyAttachmentBindingEvent(
  input: VerifyAttachmentBindingEventInput,
): Promise<KeyingVerificationResult<VerifiedAttachmentBinding>> {
  return runVerifier(async () => {
    const { body, event } = await verifyAttachmentEvent(
      "attachment.bind",
      input,
    );
    if (body.eventType !== "attachment.bind") {
      throw new Error("@tearleads/core accepted a detach as a binding");
    }
    return makeVerifiedAttachmentBinding({
      ...attachmentOf(body),
      event,
      body,
    });
  });
}

export async function verifyAttachmentDetachEvent(
  input: VerifyAttachmentDetachEventInput,
): Promise<KeyingVerificationResult<VerifiedAttachmentDetach>> {
  return runVerifier(async () => {
    const { body, event } = await verifyAttachmentEvent(
      "attachment.detach",
      input,
    );
    if (body.eventType !== "attachment.detach") {
      throw new Error("@tearleads/core accepted a binding as a detach");
    }
    return makeVerifiedAttachmentDetach({
      ...attachmentOf(body),
      event,
      body,
    });
  });
}
