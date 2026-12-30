import { expect, test } from "bun:test";
import { MAX_DOCUMENT_PEER_FRONTIERS } from "@tearleads/validators/response";
import {
  type DocumentPeerOwner,
  type DocumentPeerSpan,
  type DocumentUpdatePeers,
  judgeDocumentPeerSpans,
} from "./documentPeerSpans";

const writerUser = "writer-user";
const otherUser = "other-user";
const deviceAId = "11111111-2222-4333-8444-555555555555";
const deviceBId = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
const stateHash1 = "1".repeat(64);
const stateHash2 = "2".repeat(64);
const fpRoot = "a".repeat(64);
const fpDeviceA = "b".repeat(64);
const fpDeviceB = "c".repeat(64);
const fpOther = "d".repeat(64);

const writerRootOwner: DocumentPeerOwner = {
  deviceId: "root",
  keyFingerprint: fpRoot,
  userId: writerUser,
};

const otherRootOwner: DocumentPeerOwner = {
  deviceId: "root",
  keyFingerprint: fpOther,
  userId: otherUser,
};

function judgeAsRoot(
  committedPeers: ReadonlyMap<
    string,
    {
      readonly committedEndCounter: number;
      readonly owner: DocumentPeerOwner | null;
    }
  >,
  updates: readonly DocumentUpdatePeers[],
) {
  return judgeDocumentPeerSpans({
    committedPeers,
    updates,
    writerDeviceName: "root",
    writerKeyFingerprint: fpRoot,
    writerUserId: writerUser,
  });
}

test("the walk raises each frontier, so only a span past it needs ownership", () => {
  const verdict = judgeAsRoot(
    new Map([
      ["1", { committedEndCounter: 5, owner: otherRootOwner }],
      ["2", { committedEndCounter: 4, owner: null }],
    ]),
    [
      {
        dependencies: [],
        spans: [
          { peerId: "1", endCounter: 5 },
          { peerId: "2", endCounter: 4 },
          { peerId: "3", endCounter: 2 },
          { peerId: "3", endCounter: 6 },
        ],
      },
    ],
  );

  expect(verdict).toEqual({
    claimedPeerIds: ["3"],
    kind: "accepted",
    writerOwner: writerRootOwner,
  });
});

test("same-device state rotation is accepted while sibling device and root key are refused", () => {
  const deviceAOwner: DocumentPeerOwner = {
    deviceId: deviceAId,
    keyFingerprint: fpDeviceA,
    userId: writerUser,
  };
  const committedPeers = new Map([
    ["1", { committedEndCounter: 3, owner: deviceAOwner }],
  ]);
  const extending: DocumentUpdatePeers[] = [
    { dependencies: [], spans: [{ endCounter: 4, peerId: "1" }] },
  ];

  // Advancing UserDeviceState changes the state hash suffix, not the stable device UUID.
  expect(
    judgeDocumentPeerSpans({
      committedPeers,
      updates: extending,
      writerDeviceName: `device:${deviceAId}:${stateHash2}`,
      writerKeyFingerprint: fpDeviceA,
      writerUserId: writerUser,
    }),
  ).toEqual({
    claimedPeerIds: [],
    kind: "accepted",
    writerOwner: deviceAOwner,
  });

  // Same user, sibling device is refused.
  expect(
    judgeDocumentPeerSpans({
      committedPeers,
      updates: extending,
      writerDeviceName: `device:${deviceBId}:${stateHash1}`,
      writerKeyFingerprint: fpDeviceB,
      writerUserId: writerUser,
    }),
  ).toEqual({
    kind: "peer_owned",
    peerFrontiers: [{ committedEndCounter: 3, peerId: "1" }],
    writerOwner: {
      deviceId: deviceBId,
      keyFingerprint: fpDeviceB,
      userId: writerUser,
    },
  });

  // Same user, root signing key is refused on a device-owned peer.
  expect(judgeAsRoot(committedPeers, extending)).toEqual({
    kind: "peer_owned",
    peerFrontiers: [{ committedEndCounter: 3, peerId: "1" }],
    writerOwner: writerRootOwner,
  });
});

test("fail-closed migrated owner rows refuse even the same user's root key", () => {
  expect(
    judgeAsRoot(
      new Map([
        [
          "7",
          {
            committedEndCounter: 2,
            owner: { deviceId: "", keyFingerprint: "", userId: writerUser },
          },
        ],
      ]),
      [{ dependencies: [], spans: [{ endCounter: 3, peerId: "7" }] }],
    ),
  ).toEqual({
    kind: "peer_owned",
    peerFrontiers: [{ committedEndCounter: 2, peerId: "7" }],
    writerOwner: writerRootOwner,
  });
});

test("refused peers are named once each, in canonical order, at most the wire bound", () => {
  const peerIds = Array.from(
    { length: MAX_DOCUMENT_PEER_FRONTIERS + 2 },
    (_, index) => `${index + 10}`,
  );
  const verdict = judgeAsRoot(
    new Map(
      peerIds.map((peerId) => [
        peerId,
        { committedEndCounter: 1, owner: otherRootOwner },
      ]),
    ),
    [
      {
        dependencies: [],
        spans: peerIds.flatMap((peerId) => [
          { peerId, endCounter: 2 },
          { peerId, endCounter: 3 },
        ]),
      },
    ],
  );

  const expected = [...peerIds]
    .sort((left, right) => (left < right ? -1 : left > right ? 1 : 0))
    .slice(0, MAX_DOCUMENT_PEER_FRONTIERS)
    .map((peerId) => ({ committedEndCounter: 1, peerId }));
  expect(verdict).toEqual({
    kind: "peer_owned",
    peerFrontiers: expected,
    writerOwner: writerRootOwner,
  });
});

test("a dependency on a committed op passes, and one past the frontier is refused", () => {
  const committedPeers = new Map([
    ["7", { committedEndCounter: 4, owner: otherRootOwner }],
  ]);
  const ownSpan: DocumentPeerSpan = { peerId: "9", endCounter: 2 };

  expect(
    judgeAsRoot(committedPeers, [
      { dependencies: [{ endCounter: 4, peerId: "7" }], spans: [ownSpan] },
    ]),
  ).toEqual({
    claimedPeerIds: ["9"],
    kind: "accepted",
    writerOwner: writerRootOwner,
  });

  expect(
    judgeAsRoot(committedPeers, [
      { dependencies: [{ endCounter: 5, peerId: "7" }], spans: [ownSpan] },
    ]),
  ).toEqual({
    kind: "dependency_uncommitted",
    peerFrontiers: [{ committedEndCounter: 4, peerId: "7" }],
    writerOwner: writerRootOwner,
  });

  expect(
    judgeAsRoot(new Map(), [
      { dependencies: [{ endCounter: 1, peerId: "8" }], spans: [ownSpan] },
    ]),
  ).toEqual({
    kind: "dependency_uncommitted",
    peerFrontiers: [{ committedEndCounter: 0, peerId: "8" }],
    writerOwner: writerRootOwner,
  });
});

test("an update may depend on an earlier update of its request, never a later one", () => {
  const first: DocumentUpdatePeers = {
    dependencies: [],
    spans: [{ peerId: "9", endCounter: 3 }],
  };
  const second: DocumentUpdatePeers = {
    dependencies: [{ endCounter: 3, peerId: "9" }],
    spans: [{ peerId: "9", endCounter: 5 }],
  };

  expect(judgeAsRoot(new Map(), [first, second])).toEqual({
    claimedPeerIds: ["9"],
    kind: "accepted",
    writerOwner: writerRootOwner,
  });
  expect(judgeAsRoot(new Map(), [second, first])).toEqual({
    kind: "dependency_uncommitted",
    peerFrontiers: [{ committedEndCounter: 0, peerId: "9" }],
    writerOwner: writerRootOwner,
  });
});

test("a peer another device owns outranks an uncommitted dependency", () => {
  expect(
    judgeAsRoot(
      new Map([["1", { committedEndCounter: 2, owner: otherRootOwner }]]),
      [
        {
          dependencies: [{ endCounter: 9, peerId: "5" }],
          spans: [{ peerId: "1", endCounter: 3 }],
        },
      ],
    ),
  ).toEqual({
    kind: "peer_owned",
    peerFrontiers: [{ committedEndCounter: 2, peerId: "1" }],
    writerOwner: writerRootOwner,
  });
});

test("rejects negative or non-integer counters before crossing to WASM", () => {
  expect(() =>
    judgeAsRoot(new Map(), [
      { dependencies: [], spans: [{ endCounter: -1, peerId: "1" }] },
    ]),
  ).toThrow(RangeError);
});

test("user-recovery claims share across the same user's devices without overriding live device peers", () => {
  const judgeRecovery = (
    committedPeers: ReadonlyMap<
      string,
      {
        readonly committedEndCounter: number;
        readonly owner: DocumentPeerOwner | null;
      }
    >,
    peerId: string,
    endCounter: number,
    deviceId: string,
    keyFingerprint: string,
  ) =>
    judgeDocumentPeerSpans({
      claimAsUserRecovery: true,
      committedPeers,
      updates: [{ dependencies: [], spans: [{ endCounter, peerId }] }],
      writerDeviceName: `device:${deviceId}:${stateHash1}`,
      writerKeyFingerprint: keyFingerprint,
      writerUserId: writerUser,
    });

  const recoveryOwner: DocumentPeerOwner = {
    deviceId: "user-recovery",
    keyFingerprint: "user-recovery",
    userId: writerUser,
  };
  expect(judgeRecovery(new Map(), "50", 4, deviceAId, fpDeviceA)).toEqual({
    claimedPeerIds: ["50"],
    kind: "accepted",
    writerOwner: recoveryOwner,
  });

  const committedPeers = new Map([
    ["50", { committedEndCounter: 4, owner: recoveryOwner }],
    [
      "60",
      {
        committedEndCounter: 2,
        owner: {
          deviceId: deviceAId,
          keyFingerprint: fpDeviceA,
          userId: writerUser,
        },
      },
    ],
  ]);

  expect(judgeRecovery(committedPeers, "50", 9, deviceBId, fpDeviceB)).toEqual({
    claimedPeerIds: [],
    kind: "accepted",
    writerOwner: recoveryOwner,
  });
  expect(judgeRecovery(committedPeers, "60", 5, deviceBId, fpDeviceB)).toEqual({
    kind: "peer_owned",
    peerFrontiers: [{ committedEndCounter: 2, peerId: "60" }],
    writerOwner: recoveryOwner,
  });
});
