import { test } from "bun:test";
import {
  expectKeyingVectorFile,
  type KeyingVectorCase,
} from "../core/keyingVectors.testFixtures";
import {
  artifactCases,
  bundleCases,
} from "./userDeviceArtifactVectorCases.testFixtures";
import {
  ARTIFACT_OPERATIONS,
  artifactHashes,
} from "./userDeviceArtifactVectorOperations.testFixtures";
import {
  loadUserDeviceVectorScene,
  sceneCases,
} from "./userDeviceVectorScene.testFixtures";

const HEADER = [
  "over the chain of device/scene.jsonl. Recorded from",
  "packages/crypto/src/keying/userDeviceState/ at 30a318fc7, before the core",
  "replaced it, under Bun 1.4.3.",
];

async function expectFile(
  file: string,
  title: readonly string[],
  cases: readonly KeyingVectorCase[],
): Promise<void> {
  await expectKeyingVectorFile(
    file,
    [...title, ...HEADER],
    sceneCases(cases),
    ARTIFACT_OPERATIONS,
  );
}

test("key envelopes and keyrings normalize and match their state as the recorded vectors say", async () => {
  const scene = await loadUserDeviceVectorScene();
  await expectFile(
    "device/artifacts.jsonl",
    [
      "normalizeUserKeyEnvelopes, computeUserKeyEnvelopesHash,",
      "assertUserKeyEnvelopesMatchState, normalizeSealedUserKeyring,",
      "computeSealedUserKeyringHash, and verifyUserDeviceHeadArtifacts,",
    ],
    artifactCases(scene, await artifactHashes(scene)),
  );
});

test("a state bundle verifies and normalizes as the recorded vectors say", async () => {
  const scene = await loadUserDeviceVectorScene();
  await expectFile(
    "device/bundle.jsonl",
    ["verifyUserDeviceStateBundle and normalizeUserDeviceStateBundle,"],
    bundleCases(scene),
  );
});
