import { test } from "bun:test";
import { userHead } from "../containerAccess/containerAccessVectors.testFixtures";
import { fieldProbeCases } from "../core/keyingVectorProbes.testFixtures";
import {
  expectKeyingVectorFile,
  type KeyingVectorCase,
} from "../core/keyingVectors.testFixtures";
import { verifyContainerKekState } from "./containerKek";
import {
  containerKekRecipientEvidence,
  containerKekStateEvidence,
} from "./containerKekEvidence";
import {
  HISTORY_SCENES,
  PARENT_SCENES,
  PINNED_SCENES,
} from "./containerKekStateVectorParents.testFixtures";
import {
  ACCEPTED,
  EPOCH_SCENES,
  RECIPIENT_SCENES,
} from "./containerKekStateVectorScenes.testFixtures";
import { WRAP_SCENES } from "./containerKekStateVectorWraps.testFixtures";
import type {
  DeriveContainerKekRecipientTargetsInput,
  VerifyContainerKekStateInput,
} from "./containerKekTypes";
import {
  ALICE_KEY,
  type NamedScene,
  ROOT_WRAP,
  rootScene,
  type Scene,
  userKeyOf,
} from "./containerKekVectors.testFixtures";
import { deriveContainerKekRecipientTargets } from "./recipientTargets";

const VERIFY = "verifyContainerKekState";
const DERIVE = "deriveContainerKekRecipientTargets";

/**
 * A scene as a vector holds it: what the verifier is handed, as `input`, and
 * what of the verified values in it crosses into the core, as `crossing`.
 */
function verifyCase([name, scene]: NamedScene): KeyingVectorCase {
  const input = scene as unknown as VerifyContainerKekStateInput;
  return {
    name: `${VERIFY} of ${name}`,
    op: VERIFY,
    args: {
      input: withoutPublicKeys(scene),
      crossing: containerKekStateEvidence(input, input.keyEpoch, input.wraps),
    },
  };
}

type Manifest = Scene & { readonly state: Scene };

/** `manifest` without its public key, which is 2 KiB and read of one only. */
function withoutPublicKey(manifest: Manifest): Manifest {
  const { containerKeyPublicKey: _, ...state } = manifest.state;
  return { ...manifest, state };
}

/**
 * A scene as its vector records it: no manifest holds its public key. The
 * verifier reads the key of the current manifest only, which the vector
 * holds once, in `crossing`.
 */
function withoutPublicKeys(scene: Scene): Scene {
  const lean = (manifests: unknown) =>
    Array.isArray(manifests) ? manifests.map(withoutPublicKey) : manifests;
  const { containerManifest, containerManifestHistory, parentManifestHistory } =
    scene;
  return {
    ...scene,
    containerManifest: withoutPublicKey(containerManifest as Manifest),
    containerManifestHistory: lean(containerManifestHistory),
    parentManifestHistory: lean(parentManifestHistory),
  };
}

/** The verifier's input, with the current manifest's public key back. */
function withPublicKey(args: {
  readonly input: Scene;
  readonly crossing: { readonly containerManifest: Scene };
}): VerifyContainerKekStateInput {
  const { containerManifest } = args.input;
  const manifest = containerManifest as Manifest;
  const { containerKeyPublicKey } = args.crossing.containerManifest;
  return {
    ...args.input,
    containerManifest: {
      ...manifest,
      state: { ...manifest.state, containerKeyPublicKey },
    },
  } as unknown as VerifyContainerKekStateInput;
}

/**
 * What a scene derives its recipients from: of its manifest, only the fields
 * the derivation reads.
 */
function deriveCase([name, scene]: NamedScene): KeyingVectorCase {
  const {
    containerManifest,
    parentKekState,
    principalPolicies,
    userRecipientKeys,
  } = scene as unknown as VerifyContainerKekStateInput;
  const { state } = containerManifest;
  const input = {
    containerManifest: {
      state: {
        parentContainerId: state.parentContainerId,
        directGrants: state.directGrants,
        referencedPrincipalHeads: state.referencedPrincipalHeads,
        referencedUserDeviceHeads: state.referencedUserDeviceHeads,
      },
    },
    parentKekState,
    principalPolicies,
    userRecipientKeys,
  };
  return {
    name: `${DERIVE} of ${name}`,
    op: DERIVE,
    args: {
      input,
      crossing: containerKekRecipientEvidence(
        input as unknown as DeriveContainerKekRecipientTargetsInput,
      ),
    },
  };
}

/** A container nobody holds, handed `key` as the one user key. */
const keyCase = (name: string, key: unknown): KeyingVectorCase =>
  deriveCase([
    name,
    {
      containerManifest: {
        state: {
          parentContainerId: null,
          directGrants: [],
          referencedPrincipalHeads: [],
          referencedUserDeviceHeads: [],
        },
      },
      userRecipientKeys: [key],
    },
  ]);

/** Each field of a user's key probed, and keys at the edges of what one is. */
function userKeyCases(): KeyingVectorCase[] {
  return [
    ...fieldProbeCases(DERIVE, "key", ALICE_KEY).map(
      ({ name, args: { key } }) =>
        keyCase(`a user key ${name.slice(DERIVE.length + 1)}`, key),
    ),
    keyCase(
      "a user key at the last key epoch",
      userKeyOf(userHead("alice", { userKeyEpoch: 4096 })),
    ),
    keyCase(
      "a user key with its keys in another order",
      Object.fromEntries(Object.entries(ALICE_KEY).reverse()),
    ),
    keyCase("a user key whose epoch id names another user", {
      ...ALICE_KEY,
      userId: "bob",
    }),
    keyCase("a user key whose epoch id names another epoch", {
      ...ALICE_KEY,
      userKeyEpoch: 2,
    }),
  ];
}

/** The root's scene with each field of its one wrap probed. */
function wrapProbeCases(): KeyingVectorCase[] {
  return fieldProbeCases(VERIFY, "wrap", ROOT_WRAP).map(
    ({ name, args: { wrap } }) =>
      verifyCase([
        name.slice(VERIFY.length + 1),
        { ...rootScene, wraps: [wrap] },
      ]),
  );
}

test("container KEK states answer as their recorded vectors say", async () => {
  const verifyScenes = [
    ...ACCEPTED,
    ...EPOCH_SCENES,
    ...RECIPIENT_SCENES,
    ...WRAP_SCENES,
    ...PARENT_SCENES,
    ...PINNED_SCENES,
    ...HISTORY_SCENES,
  ];
  const deriveScenes = [
    ...ACCEPTED.slice(0, 3),
    ...RECIPIENT_SCENES,
    ...PARENT_SCENES.slice(0, 7),
  ];
  const cases = [
    ...verifyScenes.map(verifyCase),
    ...wrapProbeCases(),
    ...deriveScenes.map(deriveCase),
    ...userKeyCases(),
  ];
  await expectKeyingVectorFile(
    "container/container_kek_state.jsonl",
    [
      "verifyContainerKekState and deriveContainerKekRecipientTargets.",
      "`input` is what the verifier is handed and `crossing` what the core",
      "reads of the verified values in it.",
      "Recorded from packages/crypto/src/keying/containerKek at c03bd462e,",
      "before the core replaced it, under Bun 1.4.3.",
      "Each answer is the TypeScript's. `crossing` is the evidence as",
      "containerKekEvidence.ts writes it now: its shape changed once after",
      "the port, and every answer was held equal to the one recorded.",
    ],
    cases,
    {
      [VERIFY]: async (args: Parameters<typeof withPublicKey>[0]) => {
        const result = await verifyContainerKekState(withPublicKey(args));
        if (!result.ok) throw result.error;
        return { ...result.value };
      },
      [DERIVE]: (args: { input: DeriveContainerKekRecipientTargetsInput }) => {
        const result = deriveContainerKekRecipientTargets(args.input);
        if (!result.ok) throw result.error;
        return result.value;
      },
    },
    { ignoreCrossing: true },
  );
});
