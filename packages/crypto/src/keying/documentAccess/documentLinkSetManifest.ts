import type { AccessManifest } from "../access/accessManifestTypes";
import { encodeArtifactJson } from "../core/artifactJson";
import type {
  DocumentLinkSetManifestState,
  DocumentLinkSetStructural,
} from "./documentAccessTypes";
import {
  deriveLinkSet,
  manifestFromDerived,
  STATE_BOUND,
} from "./documentAccessWire";

/*
 * A document's link set, the containers it is in, is normalized and hashed
 * by `@tearleads/core`. Each function here is one call into it.
 */

export async function computeDocumentLinkSetStructuralHash(
  structural: DocumentLinkSetStructural,
): Promise<string> {
  return deriveLinkSet({
    case: "structural",
    value: encodeArtifactJson(structural, STATE_BOUND),
  }).structuralHash;
}

export async function computeDocumentLinkSetGrantRoot(): Promise<string> {
  return deriveLinkSet({ case: undefined }).grantRoot;
}

export async function computeDocumentLinkSetKeyTargetHash(): Promise<string> {
  return deriveLinkSet({ case: undefined }).keyTargetHash;
}

export async function deriveDocumentLinkSetManifest(
  state: DocumentLinkSetManifestState,
): Promise<AccessManifest> {
  return manifestFromDerived(
    deriveLinkSet({
      case: "state",
      value: encodeArtifactJson(state, STATE_BOUND),
    }),
  );
}
