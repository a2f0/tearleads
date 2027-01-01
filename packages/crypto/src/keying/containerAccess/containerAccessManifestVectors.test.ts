import { test } from "bun:test";
import { expectManifestVectorFile } from "../access/manifestVectors.testFixtures";
import { verifyContainerAccessManifest } from "./containerAccess";
import { containerAccessManifestEvidence } from "./containerAccessEvidence";
import { CREATE_SCENES } from "./containerAccessManifestVectorCreates.testFixtures";
import {
  GRANT_ACCEPTED,
  GRANT_SCENES,
} from "./containerAccessManifestVectorGrants.testFixtures";
import {
  PROGRESS_ACCEPTED,
  PROGRESS_SCENES,
} from "./containerAccessManifestVectorProgress.testFixtures";
import {
  ROTATION_ACCEPTED,
  ROTATION_SCENES,
} from "./containerAccessManifestVectorRotations.testFixtures";

test("container access manifests answer as their recorded vectors say", async () => {
  const scenes = [
    ...CREATE_SCENES,
    ...GRANT_SCENES,
    ...GRANT_ACCEPTED,
    ...ROTATION_SCENES,
    ...ROTATION_ACCEPTED,
    ...PROGRESS_SCENES,
    ...PROGRESS_ACCEPTED,
  ];
  // The historical f048d88be recording predates moving system slot derivation
  // and principal policy lookup into Rust; keep the vector file immutable
  // while strictly checking every input, note, and answer.
  await expectManifestVectorFile(
    "container/container_access_manifest.jsonl",
    [
      "verifyContainerAccessManifest. `input` is what the verifier is handed",
      "and `crossing` what of it the core reads.",
      "Recorded from packages/crypto/src/keying/containerAccess at f048d88be,",
      "before the core replaced it, under Bun 1.4.3.",
    ],
    "verifyContainerAccessManifest",
    scenes,
    containerAccessManifestEvidence,
    verifyContainerAccessManifest,
  );
});
