import { test } from "bun:test";
import type { VerifyDocumentLinkSetManifestInput } from "../access/accessManifestVerificationTypes";
import { expectManifestVectorFile } from "../access/manifestVectors.testFixtures";
import { verifyDocumentLinkSetManifest } from "./documentAccess";
import { documentLinkSetManifestEvidence } from "./documentAccessEvidence";
import { REFUSED } from "./documentLinkSetManifestVectorRefusals.testFixtures";
import { acceptedScenes } from "./documentLinkSetManifestVectorScenes.testFixtures";

test("document link-set manifests answer as their recorded vectors say", async () => {
  const scenes = [...(await acceptedScenes()), ...REFUSED];
  await expectManifestVectorFile(
    "document/document_link_set_manifest.jsonl",
    [
      "verifyDocumentLinkSetManifest. `input` is what the verifier is handed",
      "and `crossing` what of it the core reads.",
      "Recorded from packages/crypto/src/keying/documentAccess at c03bd462e,",
      "before the core replaced it, under Bun 1.4.3.",
    ],
    "verifyDocumentLinkSetManifest",
    scenes,
    (input: VerifyDocumentLinkSetManifestInput) =>
      documentLinkSetManifestEvidence(input),
    verifyDocumentLinkSetManifest,
  );
});
