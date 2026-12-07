import type { KeyingRefusal, SignatureObligation } from "@tearleads/core";
import { encodeArtifactJson } from "../keying/core/artifactJson";
import { recordArtifactBound } from "../keying/core/coreKeying";
import {
  keyingRefusalToError,
  throwCoreRefusal,
} from "../keying/core/coreRefusal";
import { principalKeyingClient } from "../keying/core/principalKeyingClient";
import { throwVerification } from "../keying/core/shared";
import { verify } from "../signing/verify";

/*
 * An organization's signed requests are framed and verified by
 * `@tearleads/core` (`keying/principal/organization.rs` there). Their
 * TypeScript is synchronous, so what is here settles a keying answer without
 * awaiting: `settleKeyingOutcome` of keying/core is the same rule for the
 * verifiers that are asynchronous.
 */

/** Both requests are one record of ids, hashes, and a signature. */
const REQUEST_BOUND = recordArtifactBound("organization request");

/** The `outcome` of a keying response whose result is a frame. */
type FrameOutcome =
  | { readonly case: "frame"; readonly value: Uint8Array }
  | { readonly case: "refusal"; readonly value: KeyingRefusal }
  | { readonly case: undefined; readonly value?: undefined };

function frameOf(outcome: FrameOutcome): Uint8Array {
  return outcome.case === "frame"
    ? outcome.value
    : throwCoreRefusal(outcome.value);
}

/** The bytes a replacement authorization's signature covers. */
export function organizationReplacementFrame(payload: unknown): Uint8Array {
  return frameOf(
    principalKeyingClient.organizationReplacementFrame({
      payload: encodeArtifactJson(payload, REQUEST_BOUND),
    }).outcome,
  );
}

/** The bytes a leave request's signature covers. */
export function organizationLeaveRequestFrame(payload: unknown): Uint8Array {
  return frameOf(
    principalKeyingClient.organizationLeaveRequestFrame({
      payload: encodeArtifactJson(payload, REQUEST_BOUND),
    }).outcome,
  );
}

/** Thrown, and caught below, for a leave request too long to cross. */
class OversizeLeaveRequest extends Error {}

/**
 * The bytes a leave request's signature covers, or null for a request too
 * long to be one. Its schema leaves two fields without a length, so a
 * request that passed it can still be longer than a keying request carries;
 * no signer writes one, and a verifier answers that it is not valid.
 */
export function organizationLeaveRequestFrameWithinBound(
  payload: unknown,
): Uint8Array | null {
  try {
    return frameOf(
      principalKeyingClient.organizationLeaveRequestFrame({
        payload: encodeArtifactJson(payload, {
          maxLength: REQUEST_BOUND.maxLength,
          refuseOversize: () => {
            throw new OversizeLeaveRequest();
          },
        }),
      }).outcome,
    );
  } catch (error) {
    if (error instanceof OversizeLeaveRequest) {
      return null;
    }
    throw error;
  }
}

/**
 * Throws unless the core accepted `authorization` and the one signature its
 * answer depends on verifies under `publicKey`.
 *
 * The signature is checked first. If it does not verify, its refusal is
 * thrown whatever the outcome says, because the TypeScript verifier stopped
 * there; only then is the outcome read. An acceptance that names no
 * signature, or more than one, is a fault and never an answer.
 */
export function assertOrganizationReplacementVerified(
  authorization: unknown,
  publicKey: Uint8Array,
): void {
  const { obligations, outcome } =
    principalKeyingClient.verifyOrganizationReplacement({
      // Every field of an authorization its schema accepted has a length
      // but its signature, so one over the bound has a signature that is no
      // signature, and is refused as that.
      authorization: encodeArtifactJson(authorization, {
        maxLength: REQUEST_BOUND.maxLength,
        refuseOversize: () =>
          throwVerification(
            "signature_mismatch",
            "Organization replacement signature is invalid",
          ),
      }),
      publicKey,
    });
  const refused = obligations.find(
    ({ signature, message, publicKey: key }: SignatureObligation) =>
      !verify(signature, message, key),
  );
  if (refused) {
    throw keyingRefusalToError(refused.failure);
  }
  if (outcome.case !== "value") {
    throw keyingRefusalToError(
      outcome.case === "refusal" ? outcome.value : undefined,
    );
  }
  if (obligations.length !== 1) {
    throw new Error(
      "@tearleads/core accepted an organization replacement without its signature",
    );
  }
}
