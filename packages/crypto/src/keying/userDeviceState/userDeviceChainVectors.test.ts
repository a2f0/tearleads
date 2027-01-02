import { test } from "bun:test";
import type { KeyingVectorCase } from "../core/keyingVectors.testFixtures";
import { verifyUserDeviceChain } from "./userDeviceChain";
import { expectUserDeviceSceneVectors } from "./userDeviceStateScenario.testFixtures";
import type {
  UserDeviceChainProgress,
  UserDeviceStateLink,
} from "./userDeviceStateTypes";
import {
  rootIdentity,
  type SceneIdentity,
  sceneOperation,
  type UserDeviceVectorScene,
} from "./userDeviceVectorScene.testFixtures";

const CHAIN = "verifyUserDeviceChain";

function required<T>(value: T | undefined, name: string): T {
  if (value === undefined) throw new Error(`the scene has no ${name}`);
  return value;
}

interface Chain {
  readonly identity?: unknown;
  readonly progress?: unknown;
  readonly links: readonly unknown[];
}

function chainCases(scene: UserDeviceVectorScene): KeyingVectorCase[] {
  const links: readonly UserDeviceStateLink[] = scene.bundles.map(
    (bundle) => bundle.link,
  );
  const progress = (index: number) =>
    required(scene.progress[index], "progress");
  const link = (index: number) => required(links[index], "link");
  const forged = (index: number): UserDeviceStateLink => ({
    ...link(index),
    state: {
      ...link(index).state,
      signature: required(scene.forgedSignatures[index], "signature"),
    },
  });
  const replaced = (changes: Record<number, unknown>): unknown[] =>
    links.map((current, index) =>
      index in changes ? changes[index] : current,
    );
  const noKeys = { ...link(1), addedDeviceKeys: [] };
  const cases: Record<string, Chain> = {
    "the whole chain": { links },
    "no links and no progress": { links: [] },
    "no links and verified progress": { progress: progress(4), links: [] },
    "no links and progress under another root": {
      identity: scene.otherIdentity,
      progress: progress(4),
      links: [],
    },
    "a link that is no link and progress under another root": {
      identity: scene.otherIdentity,
      progress: progress(1),
      links: [{ state: null }],
    },
    "the chain without genesis": { links: links.slice(1) },
    "a forged first signature": { links: replaced({ 0: forged(0) }) },
    "a forged last signature": { links: replaced({ 4: forged(4) }) },
    "a forged signature before a link that is no link": {
      links: replaced({ 1: forged(1), 3: { state: null } }),
    },
    "a forged signature before a repeated link": {
      links: replaced({ 1: forged(1), 3: link(2) }),
    },
    "a forged signature before a padded one": {
      links: replaced({
        1: forged(1),
        3: {
          ...link(3),
          state: { ...link(3).state, signature: ` ${link(3).state.signature}` },
        },
      }),
    },
    "missing keys before a forged signature": {
      links: replaced({ 1: noKeys, 3: forged(3) }),
    },
    "a link that is no link": { links: replaced({ 3: { state: null } }) },
    "a link dropped": { links: links.filter((_, index) => index !== 2) },
    "a link repeated": { links: [...links.slice(0, 3), ...links.slice(2)] },
    "two links swapped": { links: replaced({ 2: link(3), 3: link(2) }) },
    "a branch and then the chain": {
      links: [link(0), scene.branches.fork.bundle.link, link(2)],
    },
  };
  for (const index of links.keys()) {
    cases[`the chain resumed after link ${index + 1}`] = {
      progress: progress(index),
      links: links.slice(index + 1),
    };
  }
  return Object.entries(cases).map(
    ([name, { identity, progress: held, links: given }]) => ({
      name: `${CHAIN} of ${name}`,
      op: CHAIN,
      args: {
        identity: identity ?? scene.identity,
        ...(held === undefined ? {} : { progress: held }),
        links: given,
      },
    }),
  );
}

test("a chain verifies as the recorded vectors say", async () => {
  await expectUserDeviceSceneVectors(
    "device/chain.jsonl",
    [
      "verifyUserDeviceChain,",
      "over the chain of device/scene.jsonl. Recorded from",
      "packages/crypto/src/keying/userDeviceState/ at 30a318fc7, before the core",
      "replaced it, under Bun 1.4.3.",
    ],
    [chainCases],
    {
      [CHAIN]: sceneOperation(
        async (args: {
          identity: SceneIdentity;
          progress?: UserDeviceChainProgress | null;
          links: readonly UserDeviceStateLink[];
        }) => {
          const result = await verifyUserDeviceChain({
            identity: rootIdentity(args.identity),
            ...(args.progress === undefined ? {} : { progress: args.progress }),
            links: args.links,
          });
          if (!result.ok) throw result.error;
          return result.value;
        },
      ),
    },
  );
});
