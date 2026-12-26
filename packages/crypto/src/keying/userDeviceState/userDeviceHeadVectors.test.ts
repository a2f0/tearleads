import { test } from "bun:test";
import { MAX_USER_KEY_EPOCH } from "@tearleads/validators/util";
import {
  fieldProbeCases,
  PROBES,
} from "../core/keyingVectorProbes.testFixtures";
import type { KeyingVectorCase } from "../core/keyingVectors.testFixtures";
import {
  assertUserDeviceChainExtendsCheckpoint,
  resolveUserDeviceSigner,
  resolveUserEncryptionKey,
  userDeviceStateCheckpoint,
} from "./userDeviceChain";
import {
  deriveUserRecipientKeyEpochId,
  normalizeReferencedUserDeviceHead,
  normalizeReferencedUserDeviceHeads,
  parseUserRecipientKeyEpochId,
  referencedUserDeviceHeadFromProgress,
  userDeviceChainMatchesReference,
} from "./userDeviceHead";
import { expectUserDeviceSceneVectors } from "./userDeviceStateScenario.testFixtures";
import type {
  ReferencedUserDeviceHead,
  UserDeviceChainProgress,
  UserDeviceStateCheckpoint,
} from "./userDeviceStateTypes";
import {
  sceneOperation,
  type UserDeviceVectorScene,
} from "./userDeviceVectorScene.testFixtures";

const REF_OPS = {
  head: "normalizeReferencedUserDeviceHead",
  heads: "normalizeReferencedUserDeviceHeads",
  epochId: "deriveUserRecipientKeyEpochId",
  parseEpochId: "parseUserRecipientKeyEpochId",
  fromProgress: "referencedUserDeviceHeadFromProgress",
} as const;
const CHAIN_OPS = {
  matches: "userDeviceChainMatchesReference",
  signer: "resolveUserDeviceSigner",
  checkpoint: "assertUserDeviceChainExtendsCheckpoint",
  userKey: "resolveUserEncryptionKey",
} as const;

const OTHER_HASH = "c".repeat(64);
const OTHER_ID = "123e4567-e89b-42d3-a456-426614174000";

function required<T>(value: T | undefined, name: string): T {
  if (value === undefined) throw new Error(`the scene has no ${name}`);
  return value;
}

function named(
  op: string,
  cases: Record<string, Record<string, unknown>>,
): KeyingVectorCase[] {
  return Object.entries(cases).map(([name, args]) => ({
    name: `${op} of ${name}`,
    op,
    args,
  }));
}

function referenceCases(scene: UserDeviceVectorScene): KeyingVectorCase[] {
  const progress = (index: number) =>
    required(scene.progress[index], "progress");
  const head = referencedUserDeviceHeadFromProgress(progress(4));
  const earlier = referencedUserDeviceHeadFromProgress(progress(1));
  const other = { ...head, userId: OTHER_ID };
  return [
    ...named(REF_OPS.head, {
      "a head": { value: head },
      "a head with an extra key": { value: { ...head, extra: 1 } },
      "a head at the last key epoch": {
        value: { ...head, userKeyEpoch: MAX_USER_KEY_EPOCH },
      },
      "a head past the last key epoch": {
        value: { ...head, userKeyEpoch: MAX_USER_KEY_EPOCH + 1 },
      },
      "a head of a user id that is no UUID": {
        value: { ...head, userId: "someone" },
      },
      "a head of a user id with a lone surrogate": {
        value: { ...head, userId: "\ud800" },
      },
    }),
    ...fieldProbeCases(REF_OPS.head, "value", { ...head }),
    ...named(REF_OPS.heads, {
      "no heads": { values: [] },
      "two heads": { values: [other, head] },
      "two heads in the other order": { values: [head, other] },
      "one user twice": { values: [head, earlier] },
      "a head that is no head after a repeated user": {
        values: [head, head, null],
      },
      "user ids in code unit order": {
        values: ["", "\u{1f600}", "b", "a"].map((userId) => ({
          ...head,
          userId,
        })),
      },
    }),
    ...named(REF_OPS.epochId, {
      "a head": { reference: head },
      "an earlier head": { reference: earlier },
      "a head of a user id with a colon": {
        reference: { ...head, userId: "a:b" },
      },
    }),
    ...named(REF_OPS.fromProgress, {
      "a chain": { progress: progress(4) },
      "a chain at genesis": { progress: progress(0) },
      "a chain with no state hash": {
        progress: { ...progress(0), stateHashes: [] },
      },
    }),
  ];
}

function epochIdCases(scene: UserDeviceVectorScene): KeyingVectorCase[] {
  const head = referencedUserDeviceHeadFromProgress(
    required(scene.progress[4], "progress"),
  );
  const id = deriveUserRecipientKeyEpochId(head);
  const [, userId, , hash] = id.split(":");
  const spelled = (epoch: string) => `user:${userId}:${epoch}:${hash}`;
  const ids: Record<string, string> = {
    "an id": id,
    "an id of another kind": id.replace("user:", "group:"),
    "an id without its prefix": id.slice(5),
    "an id with a part too many": `${id}:x`,
    "an id with a part too few": `user:${userId}:3`,
    "an id of no user": `user::3:${hash}`,
    "an id of key epoch zero": spelled("0"),
    "an id of a key epoch with a leading zero": spelled("03"),
    "an id of a signed key epoch": spelled("+3"),
    "an id of a fractional key epoch": spelled("3.0"),
    "an id of a key epoch in exponent form": spelled("1e2"),
    "an id of the last key epoch": spelled(String(MAX_USER_KEY_EPOCH)),
    "an id past the last key epoch": spelled(String(MAX_USER_KEY_EPOCH + 1)),
    "an id of a key epoch past every integer": spelled("9".repeat(400)),
    "an id of a key epoch in other digits": spelled("٣"),
    "an id with an uppercase hash": `user:${userId}:3:${hash?.toUpperCase()}`,
    "an id with a short hash": `user:${userId}:3:${hash?.slice(1)}`,
    "an id with a hash and a newline": `${id}\n`,
    "an id of a user id with a lone surrogate": `user:\ud800:3:${hash}`,
    "an empty string": "",
  };
  return Object.entries(ids).map(([name, value]) => ({
    name: `${REF_OPS.parseEpochId} of ${name}`,
    op: REF_OPS.parseEpochId,
    args: { value },
  }));
}

function chainCases(scene: UserDeviceVectorScene): KeyingVectorCase[] {
  const progress = (index: number) =>
    required(scene.progress[index], "progress");
  const chain = progress(4);
  const heads = scene.progress.map(referencedUserDeviceHeadFromProgress);
  const head = (index: number) => required(heads[index], "head");
  const matches: Record<string, Record<string, unknown>> = {
    "another user's head": {
      progress: chain,
      reference: { ...head(4), userId: OTHER_ID },
    },
    "a state the chain does not hold": {
      progress: chain,
      reference: { ...head(4), userDeviceStateHash: OTHER_HASH },
    },
    "a state before its key epoch opened": {
      progress: chain,
      reference: {
        ...head(0),
        userKeyEpoch: 2,
        keyFingerprint: head(2).keyFingerprint,
      },
    },
    "a state after its key epoch closed": {
      progress: chain,
      reference: {
        ...head(4),
        userKeyEpoch: 2,
        keyFingerprint: head(2).keyFingerprint,
      },
    },
    "another key for the key epoch": {
      progress: chain,
      reference: { ...head(4), keyFingerprint: head(0).keyFingerprint },
    },
    "a key epoch the chain has not opened": {
      progress: chain,
      reference: { ...head(4), userKeyEpoch: 9 },
    },
    "key epoch zero": {
      progress: chain,
      reference: { ...head(4), userKeyEpoch: 0 },
    },
    "a head the chain has not reached": {
      progress: progress(1),
      reference: head(4),
    },
  };
  for (const index of heads.keys()) {
    matches[`head ${index + 1}`] = { progress: chain, reference: head(index) };
  }
  const signers: Record<string, Record<string, unknown>> = {};
  for (const [position, stateHash] of chain.stateHashes.entries()) {
    for (const [index, device] of chain.devices.entries()) {
      signers[`device ${index + 1} at state ${position + 1}`] = {
        progress: chain,
        stateHash,
        deviceId: device.deviceId,
        signingKeyFingerprint: device.signingKeyFingerprint,
      };
    }
  }
  const [device] = chain.devices;
  const [stateHash] = chain.stateHashes;
  if (!device || !stateHash) throw new Error("missing device");
  const signer = {
    progress: chain,
    stateHash,
    deviceId: device.deviceId,
    signingKeyFingerprint: device.signingKeyFingerprint,
  };
  Object.assign(signers, {
    "a state the chain does not hold": { ...signer, stateHash: OTHER_HASH },
    "a device the chain never held": { ...signer, deviceId: OTHER_ID },
    "a device under another key": {
      ...signer,
      signingKeyFingerprint: OTHER_HASH,
    },
    "a state the chain does not hold and a device it never held": {
      ...signer,
      stateHash: OTHER_HASH,
      deviceId: OTHER_ID,
    },
  });
  return [
    ...named(CHAIN_OPS.matches, matches),
    ...named(CHAIN_OPS.signer, signers),
    ...named(CHAIN_OPS.userKey, {
      "the head's key epoch": { progress: chain },
      "key epoch 1": { progress: chain, keyEpoch: 1 },
      "key epoch zero": { progress: chain, keyEpoch: 0 },
      "a key epoch the chain has not opened": { progress: chain, keyEpoch: 9 },
      "a fractional key epoch": { progress: chain, keyEpoch: 1.5 },
    }),
  ];
}

function checkpointCases(scene: UserDeviceVectorScene): KeyingVectorCase[] {
  const progress = (index: number) =>
    required(scene.progress[index], "progress");
  const chain = progress(4);
  const checkpoint = userDeviceStateCheckpoint(chain);
  const fork = scene.branches.fork.bundle.link.state;
  const cases: Record<string, Record<string, unknown>> = {
    "no checkpoint": { progress: chain, checkpoint: null },
    "the head's checkpoint": { progress: chain, checkpoint },
    "an earlier checkpoint": {
      progress: chain,
      checkpoint: userDeviceStateCheckpoint(progress(1)),
    },
    "a checkpoint ahead of the chain": {
      progress: progress(1),
      checkpoint,
    },
    "a checkpoint of another state": {
      progress: chain,
      checkpoint: { ...checkpoint, stateHash: OTHER_HASH },
    },
    "a checkpoint of another user": {
      progress: chain,
      checkpoint: { ...checkpoint, userId: OTHER_ID },
    },
    "a checkpoint of another user ahead of the chain": {
      progress: progress(1),
      checkpoint: { ...checkpoint, userId: OTHER_ID },
    },
    "a checkpoint past the last version with no hash": {
      progress: chain,
      checkpoint: { ...checkpoint, version: 99999, stateHash: "not a hash" },
    },
    "a checkpoint past the last version": {
      progress: chain,
      checkpoint: { ...checkpoint, version: 8193 },
    },
    "a checkpoint at the last version": {
      progress: chain,
      checkpoint: { ...checkpoint, version: 8192 },
    },
    "a checkpoint with an extra key": {
      progress: chain,
      checkpoint: { ...checkpoint, signedAt: fork.signedAt },
    },
  };
  return [
    ...named(CHAIN_OPS.checkpoint, cases),
    ...fieldProbeCases(CHAIN_OPS.checkpoint, "checkpoint", {
      ...checkpoint,
    }).map((probe) => ({ ...probe, args: { progress: chain, ...probe.args } })),
    ...PROBES.filter(
      ([name]) => name === "undefined" || name === "an object",
    ).map(([name, probe]) => ({
      name: `${CHAIN_OPS.checkpoint} of ${name}`,
      op: CHAIN_OPS.checkpoint,
      args: { progress: chain, checkpoint: probe },
    })),
  ];
}

test("referenced heads and a chain's lookups answer as the recorded vectors say", async () => {
  await expectUserDeviceSceneVectors(
    "device/heads.jsonl",
    [
      "The referenced user device head helpers of userDeviceHead.ts, and",
      "resolveUserDeviceSigner, resolveUserEncryptionKey, and",
      "assertUserDeviceChainExtendsCheckpoint of userDeviceChain.ts, over the",
      "chain of device/scene.jsonl. Recorded from",
      "packages/crypto/src/keying/userDeviceState/ at 18c966a84, under Bun 1.4.3.",
    ],
    (scene) => [
      ...referenceCases(scene),
      ...epochIdCases(scene),
      ...chainCases(scene),
      ...checkpointCases(scene),
    ],
    {
      [REF_OPS.head]: sceneOperation((args: { value: unknown }) =>
        normalizeReferencedUserDeviceHead(args.value),
      ),
      [REF_OPS.heads]: sceneOperation((args: { values: unknown[] }) =>
        normalizeReferencedUserDeviceHeads(args.values),
      ),
      [REF_OPS.epochId]: sceneOperation(
        (args: { reference: ReferencedUserDeviceHead }) =>
          deriveUserRecipientKeyEpochId(args.reference),
      ),
      [REF_OPS.parseEpochId]: (args: { value: string }) =>
        parseUserRecipientKeyEpochId(args.value),
      [CHAIN_OPS.matches]: sceneOperation(
        (args: {
          progress: UserDeviceChainProgress;
          reference: ReferencedUserDeviceHead;
        }) => userDeviceChainMatchesReference(args),
      ),
      [REF_OPS.fromProgress]: sceneOperation(
        (args: { progress: UserDeviceChainProgress }) =>
          referencedUserDeviceHeadFromProgress(args.progress),
      ),
      [CHAIN_OPS.signer]: sceneOperation(
        (args: Parameters<typeof resolveUserDeviceSigner>[0]) => {
          const resolved = resolveUserDeviceSigner(args);
          if (!resolved.ok) throw resolved.error;
          const { device, version } = resolved.value;
          return { deviceId: device.deviceId, version };
        },
      ),
      [CHAIN_OPS.checkpoint]: sceneOperation(
        (args: {
          progress: UserDeviceChainProgress;
          checkpoint: UserDeviceStateCheckpoint | null;
        }) => {
          assertUserDeviceChainExtendsCheckpoint(
            args.progress,
            args.checkpoint,
          );
          return null;
        },
      ),
      [CHAIN_OPS.userKey]: sceneOperation(
        (args: { progress: UserDeviceChainProgress; keyEpoch?: number }) => {
          const key = resolveUserEncryptionKey(args.progress, args.keyEpoch);
          return key
            ? {
                keyEpoch: key.keyEpoch,
                userEncryptionKeyFingerprint: key.userEncryptionKeyFingerprint,
              }
            : null;
        },
      ),
    },
  );
});
