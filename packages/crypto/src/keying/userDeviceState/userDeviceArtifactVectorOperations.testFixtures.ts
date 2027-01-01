import type { KeyingVectorOperations } from "../core/keyingVectors.testFixtures";
import {
  ARTIFACT_VECTOR_OPS,
  type ArtifactHashes,
} from "./userDeviceArtifactVectorCases.testFixtures";
import {
  normalizeUserDeviceStateBundle,
  verifyUserDeviceHeadArtifacts,
  verifyUserDeviceStateBundle,
} from "./userDeviceStateBundle";
import type {
  UnsignedUserDeviceState,
  UserDeviceChainProgress,
  UserDeviceStateBundle,
} from "./userDeviceStateTypes";
import {
  rootIdentity,
  type SceneIdentity,
  sceneOperation,
  sceneOperationOn,
  type UserDeviceVectorScene,
} from "./userDeviceVectorScene.testFixtures";
import {
  assertUserKeyEnvelopesMatchState,
  computeUserKeyEnvelopesHash,
  normalizeUserKeyEnvelopes,
} from "./userKeyEnvelopes";
import {
  computeSealedUserKeyringHash,
  normalizeSealedUserKeyring,
} from "./userKeyring";

/** A verifier's answer as a vector records it: its value, or what it threw. */
function answerOf<T>(
  result: { ok: true; value: T } | { ok: false; error: Error },
): T {
  if (!result.ok) throw result.error;
  return result.value;
}

export async function artifactHashes(
  scene: UserDeviceVectorScene,
): Promise<ArtifactHashes> {
  const last = scene.bundles[4];
  const rotation = scene.bundles[2];
  if (!last || !rotation) throw new Error("missing bundle");
  return {
    partialEnvelopes: await computeUserKeyEnvelopesHash(
      last.keyEnvelopes.slice(1),
    ),
    earlierKeyring: await computeSealedUserKeyringHash(
      rotation.sealedUserKeyring,
    ),
  };
}

export const ARTIFACT_OPERATIONS: KeyingVectorOperations = {
  [ARTIFACT_VECTOR_OPS.envelopes]: sceneOperationOn(
    "value",
    normalizeUserKeyEnvelopes,
  ),
  [ARTIFACT_VECTOR_OPS.envelopesHash]: sceneOperationOn(
    "value",
    computeUserKeyEnvelopesHash,
  ),
  [ARTIFACT_VECTOR_OPS.envelopesMatch]: sceneOperation(
    (args: { state: UnsignedUserDeviceState; value: unknown }) =>
      assertUserKeyEnvelopesMatchState(args.state, args.value),
  ),
  [ARTIFACT_VECTOR_OPS.keyring]: sceneOperationOn(
    "value",
    normalizeSealedUserKeyring,
  ),
  [ARTIFACT_VECTOR_OPS.keyringHash]: sceneOperationOn(
    "value",
    computeSealedUserKeyringHash,
  ),
  [ARTIFACT_VECTOR_OPS.headArtifacts]: sceneOperation(
    async (args: {
      progress: UserDeviceChainProgress;
      keyEnvelopes: unknown;
      sealedUserKeyring: unknown;
    }) => {
      const { keyEnvelopes, sealedUserKeyring } = answerOf(
        await verifyUserDeviceHeadArtifacts(args),
      );
      return { keyEnvelopes, sealedUserKeyring };
    },
  ),
  [ARTIFACT_VECTOR_OPS.bundle]: sceneOperation(
    async (args: {
      identity: SceneIdentity;
      progress: UserDeviceChainProgress | null;
      bundle: UserDeviceStateBundle;
    }) =>
      answerOf(
        await verifyUserDeviceStateBundle({
          identity: rootIdentity(args.identity),
          progress: args.progress,
          bundle: args.bundle,
        }),
      ),
  ),
  [ARTIFACT_VECTOR_OPS.normalizeBundle]: sceneOperationOn(
    "bundle",
    normalizeUserDeviceStateBundle,
  ),
};
