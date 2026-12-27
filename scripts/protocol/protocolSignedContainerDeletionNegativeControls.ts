import type { NegativeControl } from "./protocolNegativeControlTypes";

const MODULE = "formal/tla/container-keying/SignedContainerDeletion.tla";
const HONEST = "formal/tla/container-keying/SignedContainerDeletion.cfg";
const ADVERSARY =
  "formal/tla/container-keying/SignedContainerDeletionAdversary.cfg";

export const SIGNED_CONTAINER_DELETION_NEGATIVE_CONTROLS: readonly NegativeControl[] =
  [
    {
      id: "folder-deletion-on-the-servers-word",
      module: MODULE,
      config: ADVERSARY,
      constants: { RequireProof: "FALSE" },
      expect: { kind: "invariant", name: "LeftOutOnlyByAnAdmin" },
      why: "Without a signed deletion the server alone can hide a live folder from a group's key change (#4202).",
    },
    {
      id: "folder-deletion-proof-refused-to-later-admin",
      module: MODULE,
      config: HONEST,
      constants: { ServeProofToLaterAdmin: "FALSE" },
      expect: { kind: "invariant", name: "HonestServerNeverRefused" },
      why: "An admin of the group who could not read the folder when it was deleted has to leave it out as well.",
    },
    {
      id: "folder-deletion-refused-after-ancestor-change",
      module: MODULE,
      config: HONEST,
      constants: { RefuseOlderPath: "TRUE" },
      expect: { kind: "invariant", name: "HonestServerNeverRefused" },
      why: "The folder above changes after an honest deletion, and a deleted folder can never cite the newer state.",
    },
    {
      id: "folder-deletion-refused-after-signer-left",
      module: MODULE,
      config: HONEST,
      constants: { RefuseSignerRevokedSince: "TRUE" },
      expect: { kind: "invariant", name: "HonestServerNeverRefused" },
      why: "The rule for document purges would block every later key change of a group once the person who deleted a folder has left.",
    },
    {
      id: "folder-deletion-of-superseded-head",
      module: MODULE,
      config: ADVERSARY,
      constants: { BindLeafHead: "FALSE" },
      expect: { kind: "invariant", name: "RevokedSignerNeedsUnseenLeaf" },
      why: "A former admin could delete the state of a folder that the device has already seen replaced.",
    },
    {
      id: "folder-deletion-with-regressed-citation",
      module: MODULE,
      config: ADVERSARY,
      constants: { RefuseCitationRegression: "FALSE" },
      expect: { kind: "invariant", name: "RevokedSignerNeedsUnseenLeaf" },
      why: "A former admin could delete the current state of a folder through an older state of the folder above than that state cites.",
    },
    {
      id: "folder-deletion-drops-unconfirmed-grant",
      module: MODULE,
      config: ADVERSARY,
      constants: { KeepUnconfirmedGrant: "FALSE" },
      expect: { kind: "invariant", name: "DroppedGrantNeedsUnseenRevocation" },
      why: "A device that knows that the signer has lost access must not remove the folder's grant from the group's signed policy.",
    },
    {
      id: "folder-deletion-bare-device-id-fallback",
      module: MODULE,
      config: ADVERSARY,
      constants: { BindDeviceStateHash: "FALSE" },
      expect: { kind: "invariant", name: "AcceptedProofBindsDeviceState" },
      why: "Accepting a deletion proof through bare device_id fallback without binding the active device to its cited state_hash admits a forged device state (#4527).",
    },
  ];
