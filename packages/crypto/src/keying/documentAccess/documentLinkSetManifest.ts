import type { AccessManifest } from "../access/accessManifestTypes";
import { encodeArtifactJson } from "../core/artifactJson";
import type { DocumentLinkSetManifestState } from "./documentAccessTypes";
import {
  deriveLinkSet,
  manifestFromDerived,
  STATE_BOUND,
} from "./documentAccessWire";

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
