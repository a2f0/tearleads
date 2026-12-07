import { containerWrappingPublicKeyForTest } from "../containerKek/containerWrapping.testFixtures";

/*
 * The values the container access vector tests build their cases from.
 * Nothing here is signed: a vector holds what a verifier is handed, and a
 * verified value is handed to it as a plain object.
 */

export const hash = (byte: string) => byte.repeat(32);

export const ORGANIZATION = "organization-1";

/** A system slot: `sys_v1_` and 43 characters of the URL base64 alphabet. */
export const SLOT = `sys_v1_${"A-_z0".repeat(8)}abc`;

/** Two ML-KEM-1024 public keys, as base64. */
export const KEY_1 = containerWrappingPublicKeyForTest("vector-key-epoch-1");
export const KEY_2 = containerWrappingPublicKeyForTest("vector-key-epoch-2");

export const userHead = (
  userId: unknown,
  fields: Record<string, unknown> = {},
) => ({
  userId,
  userDeviceStateHash: hash("ef"),
  userKeyEpoch: 1,
  keyFingerprint: hash("12"),
  ...fields,
});

export const groupHead = (
  principalId: unknown,
  fields: Record<string, unknown> = {},
) => ({
  principalType: "group",
  principalId,
  version: 3,
  keyEpoch: 2,
  stateHash: hash("ab"),
  keyFingerprint: hash("cd"),
  ...fields,
});

export const grant = (
  subjectType: unknown,
  subjectId: unknown,
  accessLevel: unknown = "admin",
) => ({ accessLevel, subjectId, subjectType });

/** A container's state: a root that `alice` administers. */
export const rootState = {
  version: 1,
  containerId: "container-root",
  organizationId: ORGANIZATION,
  epoch: 1,
  previousManifestHash: null,
  eventHash: hash("e1"),
  parentContainerId: null,
  parentManifestHash: null,
  metadataDocumentId: "document-root",
  systemSlot: null,
  containerKeyEpochId: "key-epoch-1",
  containerKeyPublicKey: KEY_1,
  directGrants: [grant("user", "alice")],
  referencedPrincipalHeads: [],
  referencedUserDeviceHeads: [userHead("alice")],
};

/** A verified manifest as a verifier is handed one. */
export const verified = <State extends Record<string, unknown>>(
  state: State,
  byte: string,
) => ({
  state,
  manifestHash: hash(byte),
});

/** A policy of `group` at `head`, with `members`. */
export const policyOf = (
  head: ReturnType<typeof groupHead>,
  members: readonly string[],
  history: readonly unknown[] = [],
) => ({
  principalType: head.principalType,
  principalId: head.principalId,
  version: head.version,
  keyEpoch: head.keyEpoch,
  stateHash: head.stateHash,
  state: { ...head },
  projection: members.map((userId) => ({ userId })),
  grants: [],
  history,
});
