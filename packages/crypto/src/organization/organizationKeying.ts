import type { KeyingRefusal, SignatureObligation } from "@tearleads/core";
import { encodeArtifactJson } from "../keying/core/artifactJson";
import { recordArtifactBound } from "../keying/core/coreKeying";
import {
  keyingRefusalToError,
  throwCoreRefusal,
} from "../keying/core/coreRefusal";
import { principalKeyingClient } from "../keying/core/principalKeyingClient";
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
      authorization: encodeArtifactJson(authorization, REQUEST_BOUND),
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
