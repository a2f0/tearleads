import { test } from "bun:test";
import { base64ToBytes } from "@tearleads/encoding";
import {
  expectKeyingVectorFile,
  type KeyingVectorCase,
} from "../core/keyingVectors.testFixtures";
import {
  advanceUserDeviceChain,
  verifyUserDeviceChain,
} from "./userDeviceChain";
import {
  advanceCases,
  CHAIN,
  chainCases,
  SIGNATURE,
  signatureCases,
} from "./userDeviceChainVectorCases.testFixtures";
import { assertUserDeviceStateSignature } from "./userDeviceState";
import { getUserDeviceStateTransitionMismatch } from "./userDeviceStateTransition";
import type {
  SignedUserDeviceState,
  UnsignedUserDeviceState,
  UserDeviceChainProgress,
  UserDeviceStateLink,
} from "./userDeviceStateTypes";
import {
  ADVANCE,
  MISMATCH,
  transitionCases,
} from "./userDeviceTransitionVectorCases.testFixtures";
import {
  loadUserDeviceVectorScene,
  rootIdentity,
  type SceneIdentity,
  sceneCases,
  sceneOperation,
  withRetiredDevices,
} from "./userDeviceVectorScene.testFixtures";

const HEADER = [
  "over the chain of device/scene.jsonl. Recorded from",
  "packages/crypto/src/keying/userDeviceState/ at 30a318fc7, before the core",
  "replaced it, under Bun 1.4.3.",
];

/** A verifier's answer as a vector records it: its value, or what it threw. */
function answerOf<T>(
  result: { ok: true; value: T } | { ok: false; error: Error },
): T {
  if (!result.ok) throw result.error;
  return result.value;
}

const operations = {
  [MISMATCH]: sceneOperation(
    (args: {
      previous: UserDeviceChainProgress | null;
      next: UnsignedUserDeviceState;
      retired?: number;
    }) =>
      getUserDeviceStateTransitionMismatch({
        previous: withRetiredDevices(args.previous, args.retired),
        next: args.next,
      }),
  ),
  [ADVANCE]: sceneOperation(
    async (args: {
      identity: SceneIdentity;
      progress: UserDeviceChainProgress | null;
      link: UserDeviceStateLink;
      retired?: number;
    }) =>
      answerOf(
        await advanceUserDeviceChain({
          identity: rootIdentity(args.identity),
          progress: withRetiredDevices(args.progress, args.retired),
          link: args.link,
        }),
      ),
  ),
  [CHAIN]: sceneOperation(
    async (args: {
      identity: SceneIdentity;
      progress?: UserDeviceChainProgress | null;
      links: readonly UserDeviceStateLink[];
    }) =>
      answerOf(
        await verifyUserDeviceChain({
          identity: rootIdentity(args.identity),
          ...(args.progress === undefined ? {} : { progress: args.progress }),
          links: args.links,
        }),
      ),
  ),
  [SIGNATURE]: sceneOperation(
    async (args: { state: SignedUserDeviceState; signerPublicKey: string }) => {
      await assertUserDeviceStateSignature(
        args.state,
        base64ToBytes(args.signerPublicKey),
      );
      return null;
    },
  ),
};

async function expectFile(
  file: string,
  title: string,
  cases: readonly KeyingVectorCase[],
): Promise<void> {
  await expectKeyingVectorFile(
    file,
    [title, ...HEADER],
    sceneCases(cases),
    operations,
  );
}

test("a state follows a chain, or does not, as the recorded vectors say", async () => {
  const scene = await loadUserDeviceVectorScene();
  await expectFile(
    "device/transition.jsonl",
    "getUserDeviceStateTransitionMismatch, and advanceUserDeviceChain's refusal of the same,",
    transitionCases(scene),
  );
});

test("a link extends a chain as the recorded vectors say", async () => {
  const scene = await loadUserDeviceVectorScene();
  await expectFile(
    "device/advance.jsonl",
    "advanceUserDeviceChain and assertUserDeviceStateSignature,",
    [...advanceCases(scene), ...signatureCases(scene)],
  );
});

test("a chain verifies as the recorded vectors say", async () => {
  const scene = await loadUserDeviceVectorScene();
  await expectFile(
    "device/chain.jsonl",
    "verifyUserDeviceChain,",
    chainCases(scene),
  );
});
