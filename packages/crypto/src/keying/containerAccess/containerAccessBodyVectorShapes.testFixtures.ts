/* The bodies the container access body vectors are built from. */

import {
  grant,
  groupHead,
  hash,
  KEY_1,
  userHead,
} from "./containerAccessVectors.testFixtures";

export const noKey = { containerKeyEpochId: null, containerKeyPublicKey: null };

export const create = {
  eventType: "container.create",
  parentContainerId: null,
  parentManifestHash: null,
  metadataDocumentId: "document-1",
  systemSlot: null,
  ...noKey,
  directGrants: [grant("user", "alice"), grant("group", "group-1", "write")],
  referencedPrincipalHeads: [groupHead("group-1")],
  referencedUserDeviceHeads: [userHead("alice")],
};

export const userGrant = {
  eventType: "container.grant",
  ...noKey,
  grant: grant("user", "bob", "read"),
  referencedPrincipalHead: null,
  referencedUserDeviceHead: userHead("bob"),
};

export const groupGrant = {
  ...userGrant,
  grant: grant("group", "group-1", "write"),
  referencedPrincipalHead: groupHead("group-1"),
  referencedUserDeviceHead: null,
};

export const revoke = {
  eventType: "container.revoke",
  parentManifestHash: null,
  ...noKey,
  keyringHash: hash("a1"),
  predecessorBridgeHash: hash("b1"),
  referencedUserDeviceHeads: [userHead("alice")],
  subjectId: "bob",
  subjectType: "user",
};

export const rekey = {
  eventType: "container.rekey",
  parentManifestHash: hash("c1"),
  containerKeyEpochId: "key-epoch-2",
  containerKeyPublicKey: KEY_1,
  keyringHash: hash("a1"),
  predecessorBridgeHash: hash("b1"),
  referencedPrincipalHeads: [groupHead("group-1")],
  referencedUserDeviceHeads: [userHead("alice")],
};

export const recite = { eventType: "container.recite", ...noKey };

export const move = {
  eventType: "container.move",
  parentContainerId: "container-parent",
  parentManifestHash: hash("c1"),
  ...noKey,
  keyringHash: hash("a1"),
  predecessorBridgeHash: hash("b1"),
  referencedUserDeviceHeads: [userHead("alice")],
};

export const reversed = (value: Record<string, unknown>) =>
  Object.fromEntries(Object.entries(value).reverse());

/** A key of the right length whose coefficients are out of range. */
const BAD_COEFFICIENTS = btoa("\xff".repeat(1568));

export const KEYS: readonly (readonly [string, unknown])[] = [
  [
    "a key and its epoch",
    { containerKeyEpochId: "e", containerKeyPublicKey: KEY_1 },
  ],
  ["a key without an epoch", { containerKeyPublicKey: KEY_1 }],
  ["an epoch without a key", { containerKeyEpochId: "e" }],
  ["a key that is a number", { containerKeyPublicKey: 1 }],
  ["a key that is not base64", { containerKeyPublicKey: "not base64!" }],
  ["a key with a lone surrogate", { containerKeyPublicKey: "\ud800" }],
  ["an empty key", { containerKeyPublicKey: "" }],
  ["a short key", { containerKeyPublicKey: btoa("short") }],
  ["a key without its padding", { containerKeyPublicKey: "QQ" }],
  ["a key of one stray character", { containerKeyPublicKey: "QUJDR" }],
  ["a key with padding inside", { containerKeyPublicKey: "QQ==QQ==" }],
  ["a key and a newline", { containerKeyPublicKey: `${KEY_1}\n` }],
  ["a key with a space", { containerKeyPublicKey: ` ${KEY_1}` }],
  [
    "a key with other trailing bits",
    {
      containerKeyPublicKey: `${KEY_1.slice(0, -1)}${KEY_1.endsWith("A") ? "B" : "A"}`,
    },
  ],
  ["a key one byte long", { containerKeyPublicKey: btoa("x".repeat(1569)) }],
  [
    "a key with bad coefficients",
    { containerKeyEpochId: "e", containerKeyPublicKey: BAD_COEFFICIENTS },
  ],
  [
    "a key with bad coefficients and no epoch",
    { containerKeyPublicKey: BAD_COEFFICIENTS },
  ],
  [
    "an epoch that is a number and a bad key",
    { containerKeyEpochId: 1, containerKeyPublicKey: 1 },
  ],
  [
    "an epoch with a lone surrogate",
    { containerKeyEpochId: "e\ud800", containerKeyPublicKey: KEY_1 },
  ],
];
