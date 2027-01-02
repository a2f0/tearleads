import { test } from "bun:test";
import { MAX_USER_KEY_EPOCH } from "@tearleads/validators/util";
import { fieldProbeCases } from "../core/keyingVectorProbes.testFixtures";
import type { KeyingVectorCase } from "../core/keyingVectors.testFixtures";
import { resolveUserDeviceSigner } from "./userDeviceChain";
import {
  deriveUserRecipientKeyEpochId,
  normalizeReferencedUserDeviceHead,
  normalizeReferencedUserDeviceHeads,
  parseUserRecipientKeyEpochId,
} from "./userDeviceHead";
import { expectUserDeviceSceneVectors } from "./userDeviceStateScenario.testFixtures";
import type { ReferencedUserDeviceHead } from "./userDeviceStateTypes";
import {
  sceneOperation,
  sceneOperationOn,
  type UserDeviceVectorScene,
} from "./userDeviceVectorScene.testFixtures";

const REF_OPS = {
  head: "normalizeReferencedUserDeviceHead",
  heads: "normalizeReferencedUserDeviceHeads",
  epochId: "deriveUserRecipientKeyEpochId",
  parseEpochId: "parseUserRecipientKeyEpochId",
} as const;
const SIGNER = "resolveUserDeviceSigner";
/** The operations of the file that only the core still has. */
const CORE_ONLY = [
  "assertUserDeviceChainExtendsCheckpoint",
  "referencedUserDeviceHeadFromProgress",
  "resolveUserEncryptionKey",
  "userDeviceChainMatchesReference",
] as const;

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

/** The head that cites the last state of the scene's chain at `index`. */
function headOf(
  scene: UserDeviceVectorScene,
  index: number,
): ReferencedUserDeviceHead {
  const { head, stateHashes } = required(scene.progress[index], "progress");
  return {
    userId: head.userId,
    userDeviceStateHash: required(stateHashes.at(-1), "state hash"),
    userKeyEpoch: head.keyEpoch,
    keyFingerprint: head.userEncryptionKeyFingerprint,
  };
}

function referenceCases(scene: UserDeviceVectorScene): KeyingVectorCase[] {
  const head = headOf(scene, 4);
  const earlier = headOf(scene, 1);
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
  ];
}

function epochIdCases(scene: UserDeviceVectorScene): KeyingVectorCase[] {
  const head = headOf(scene, 4);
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

function signerCases(scene: UserDeviceVectorScene): KeyingVectorCase[] {
  const chain = required(scene.progress[4], "progress");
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
  return named(SIGNER, signers);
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
    [referenceCases, epochIdCases, signerCases],
    {
      [REF_OPS.head]: sceneOperationOn(
        "value",
        normalizeReferencedUserDeviceHead,
      ),
      [REF_OPS.heads]: sceneOperationOn(
        "values",
        normalizeReferencedUserDeviceHeads,
      ),
      [REF_OPS.epochId]: sceneOperationOn(
        "reference",
        deriveUserRecipientKeyEpochId,
      ),
      [REF_OPS.parseEpochId]: (args: { value: string }) =>
        parseUserRecipientKeyEpochId(args.value),
      [SIGNER]: sceneOperation(
        (args: Parameters<typeof resolveUserDeviceSigner>[0]) => {
          const resolved = resolveUserDeviceSigner(args);
          if (!resolved.ok) throw resolved.error;
          const { device, version } = resolved.value;
          return { deviceId: device.deviceId, version };
        },
      ),
    },
    { coreOnly: CORE_ONLY },
  );
});
