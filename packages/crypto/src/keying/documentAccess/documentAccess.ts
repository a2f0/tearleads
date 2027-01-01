import {
  holdToWhatCrossedApart,
  planManifestCrossing,
} from "../access/accessManifestCrossing";
import type { VerifyDocumentLinkSetManifestInput } from "../access/accessManifestVerificationTypes";
import { citedText, required } from "../access/accessWire";
import { accessManifestCheckpointFromManifest } from "../access/checkpoints";
import { encodeArtifactJson } from "../core/artifactJson";
import { throwCoreRefusal } from "../core/coreRefusal";
import { documentKeyingClient } from "../core/documentKeyingClient";
import { runVerifier } from "../core/shared";
import type { KeyingVerificationResult } from "../core/verificationError";
import { documentLinkSetManifestEvidence } from "./documentAccessEvidence";
import type { VerifiedDocumentLinkSetManifest } from "./documentAccessTypes";
import { makeVerifiedDocumentLinkSetManifest } from "./documentAccessTypes";
import {
  BODY_BOUND,
  crossEvidence,
  type DerivedLinkSet,
  fitInOneVerification,
  linkSetStateFromJson,
  manifestFromDerived,
  pathArtifacts,
} from "./documentAccessWire";

type Input = VerifyDocumentLinkSetManifestInput;

/**
 * What the core derived for an event, which a request that set
 * `receivedApart` is answered with apart from an acceptance. Any other
 * answer to either kind of request is a fault, and never an acceptance.
 */
function derivedOf(
  outcome: ReturnType<
    (typeof documentKeyingClient)["verifyDocumentLinkSetManifest"]
  >["outcome"],
  receivedApart: boolean,
): DerivedLinkSet {
  if (outcome.case === "refusal" || outcome.case === undefined) {
    return throwCoreRefusal(outcome.value);
  }
  if ((outcome.case === "derivedApart") !== receivedApart) {
    throw new Error(
      "@tearleads/core answered a link-set verification it was not asked",
    );
  }
  return outcome.value;
}

/** What of a verification crosses in its one call. */
function planCrossing(input: Input) {
  const body = encodeArtifactJson(input.event.body, BODY_BOUND);
  // The verified values, and apart from them the paths to the containers
  // the document is in: a document in many deep containers has thousands.
  const [verified, paths, pathHashes] = crossEvidence(
    (write) => {
      const {
        containers,
        chains,
        authorizingContainerPaths,
        pathHashes,
        principalPolicies,
        ...rest
      } = documentLinkSetManifestEvidence(input, write).evidence;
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
    [body],
  );
  const evidence = required(verified);
  const { received, receivedApart, checkpoint } = planManifestCrossing(
    input,
    [body, evidence, paths, pathHashes],
    fitInOneVerification,
  );
  return {
    body,
    evidence,
    paths,
    pathHashes,
    manifest: received,
    receivedApart,
    checkpoint,
  };
}

/**
 * Verifies the manifest a link-set event leaves behind, as `@tearleads/core`
 * decides it in one call: the event's body, the state it leaves the
 * document's link set in, the manifest of that state, its expected hash, and
 * its local checkpoint.
 *
 * Two things cross apart, after that call and where the TypeScript checked
 * them: a manifest as received that is too long to cross beside the rest,
 * which `verifyAccessManifest` then reads in parts, and a checkpoint path
 * too long for one call.
 */
export async function verifyDocumentLinkSetManifest(
  input: Input,
): Promise<KeyingVerificationResult<VerifiedDocumentLinkSetManifest>> {
  return runVerifier(async () => {
    const crossing = planCrossing(input);
    const { outcome } = documentKeyingClient.verifyDocumentLinkSetManifest({
      ...crossing,
      expectedManifestHash: citedText(input.expectedManifestHash),
    });
    const derived = derivedOf(outcome, crossing.receivedApart);
    const state = linkSetStateFromJson(derived.state);
    const verified = {
      manifest: manifestFromDerived(derived, state),
      manifestHash: derived.manifestHash,
    };
    if (verified.manifestHash !== input.expectedManifestHash) {
      throw new Error(
        "@tearleads/core accepted a manifest that does not have its expected hash",
      );
    }
    await holdToWhatCrossedApart(input, crossing, verified);
    return makeVerifiedDocumentLinkSetManifest({
      ...verified,
      event: input.event,
      state,
      checkpoint: accessManifestCheckpointFromManifest(verified),
    });
  });
}
