import { test } from "bun:test";
import type { VerifyContainerAccessManifestInput } from "../access/accessManifestVerificationTypes";
import {
  expectKeyingVectorFile,
  type KeyingVectorCase,
} from "../core/keyingVectors.testFixtures";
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
import type { NamedScene } from "./containerAccessManifestVectorScenes.testFixtures";

const OP = "verifyContainerAccessManifest";

/**
 * A scene as a vector holds it: what the verifier is handed, as `input`, and
 * what of it crosses into the core, as `crossing`.
 */
async function caseOf([name, scene]: NamedScene): Promise<KeyingVectorCase> {
  const input = scene as unknown as VerifyContainerAccessManifestInput;
  return {
    name: `${OP} of ${name}`,
    op: OP,
    args: {
      input: scene,
      crossing: {
        ...containerAccessManifestEvidence(input),
        expectedManifestHash: input.expectedManifestHash,
        manifest: input.manifest,
        localCheckpoint: input.localCheckpoint,
      },
    },
  };
}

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
  await expectKeyingVectorFile(
    "container/container_access_manifest.jsonl",
    [
      "verifyContainerAccessManifest. `input` is what the verifier is handed",
      "and `crossing` what of it the core reads.",
      "Recorded from packages/crypto/src/keying/containerAccess at f048d88be,",
      "before the core replaced it, under Bun 1.4.3.",
    ],
    await Promise.all(scenes.map(caseOf)),
    {
      [OP]: async (args: { input: VerifyContainerAccessManifestInput }) => {
        const result = await verifyContainerAccessManifest(args.input);
        if (!result.ok) throw result.error;
        const { manifest, manifestHash, state, checkpoint } = result.value;
        return { manifest, manifestHash, state, checkpoint };
      },
    },
    // The historical f048d88be recording predates removing organizationMetadataSlot
    // from crossing evidence; keep the vector file immutable while still checking
    // every remaining crossing field, note, input, and answer.
    { ignoredCrossingFields: ["organizationMetadataSlot"] },
  );
});
