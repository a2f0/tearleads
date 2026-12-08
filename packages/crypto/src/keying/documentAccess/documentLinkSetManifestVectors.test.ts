import { test } from "bun:test";
import type { VerifyDocumentLinkSetManifestInput } from "../access/accessManifestVerificationTypes";
import {
  expectKeyingVectorFile,
  type KeyingVectorCase,
} from "../core/keyingVectors.testFixtures";
import { verifyDocumentLinkSetManifest } from "./documentAccess";
import { documentLinkSetManifestEvidence } from "./documentAccessEvidence";
import type { NamedScene } from "./documentAccessVectors.testFixtures";
import { REFUSED } from "./documentLinkSetManifestVectorRefusals.testFixtures";
import { acceptedScenes } from "./documentLinkSetManifestVectorScenes.testFixtures";

const OP = "verifyDocumentLinkSetManifest";

/**
 * A scene as a vector holds it: what the verifier is handed, as `input`, and
 * what of it crosses into the core, as `crossing`.
 */
function caseOf([name, scene]: NamedScene): KeyingVectorCase {
  const input = scene as unknown as VerifyDocumentLinkSetManifestInput;
  return {
    name: `${OP} of ${name}`,
    op: OP,
    args: {
      input: scene,
      crossing: {
        ...documentLinkSetManifestEvidence(input),
        expectedManifestHash: input.expectedManifestHash,
        manifest: input.manifest,
        localCheckpoint: input.localCheckpoint,
      },
    },
  };
}

test("document link-set manifests answer as their recorded vectors say", async () => {
  const scenes = [...(await acceptedScenes()), ...REFUSED];
  await expectKeyingVectorFile(
    "document/document_link_set_manifest.jsonl",
    [
      "verifyDocumentLinkSetManifest. `input` is what the verifier is handed",
      "and `crossing` what of it the core reads.",
      "Recorded from packages/crypto/src/keying/documentAccess at c03bd462e,",
      "before the core replaced it, under Bun 1.4.3.",
    ],
    scenes.map(caseOf),
    {
      [OP]: async (args: { input: VerifyDocumentLinkSetManifestInput }) => {
        const result = await verifyDocumentLinkSetManifest(args.input);
        if (!result.ok) throw result.error;
        const { manifest, manifestHash, state, checkpoint } = result.value;
        return { manifest, manifestHash, state, checkpoint };
      },
    },
    { ignoreCrossing: true },
  );
});
