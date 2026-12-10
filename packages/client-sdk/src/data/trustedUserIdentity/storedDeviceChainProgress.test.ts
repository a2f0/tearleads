import { afterEach, expect, test } from "bun:test";
import {
  generateUserDeviceKeys,
  toFingerprint,
  type UserDeviceChainProgress,
  type UserDeviceStateLink,
  userDeviceStateCheckpoint,
} from "@tearleads/crypto";
import {
  createUserRoot,
  refusalCodeOf,
  UserDeviceChainFixture,
} from "@tearleads/crypto/user-device-state-test-fixtures";
import { createTestExecSql } from "@tearleads/test-utils";
import type { ExecSql } from "../sqlite/sqlSchema";
import type { UserDeviceChainSource } from "./deviceChainExtension";
import { createUserDeviceChainResolver } from "./deviceSigners";
import {
  encodeStoredChain,
  restoreStoredChain,
} from "./storedDeviceChainProgress";
import { createTestTrustedUserIdentity } from "./testFixtures";
import { createSqliteUserDeviceChainCheckpointStore } from "./userDeviceChainCheckpointStore";

const closers: (() => void)[] = [];
afterEach(() => {
  for (const close of closers.splice(0)) close();
});

/**
 * A user whose chain is five states: two devices at genesis, a third added,
 * the second removed (key epoch 2), a fourth added, and the third removed
 * (key epoch 3). The server serves `served` of them.
 */
async function createPeer(name: string) {
  const { close, execSql } = await createTestExecSql(`stored-chain-${name}`);
  closers.push(close);
  const root = createUserRoot();
  const [laptop, phone, tablet, spare] = [0, 1, 2, 3].map(() =>
    generateUserDeviceKeys(),
  );
  if (!laptop || !phone || !tablet || !spare) throw new Error("no device");
  const chain = new UserDeviceChainFixture(root);
  const history: UserDeviceChainProgress[] = [];
  for (const change of [
    { add: [laptop, phone] },
    { add: [tablet], signer: laptop },
    { remove: [phone], signer: laptop },
    { add: [spare], signer: laptop },
    { remove: [tablet], signer: laptop },
  ]) {
    await chain.apply(change);
    history.push(chain.verified);
  }
  const identity = createTestTrustedUserIdentity({
    encapsulationKeyFingerprint: await toFingerprint(
      root.identity.rootRecoveryPublicKey,
    ),
    encapsulationPublicKey: root.identity.rootRecoveryPublicKey,
    signingKeyFingerprint: await toFingerprint(
      root.identity.rootSigningPublicKey,
    ),
    signingPublicKey: root.identity.rootSigningPublicKey,
    userId: root.identity.userId,
  });
  const server: { served: number; headHash: string | null } = {
    served: 3,
    headHash: null,
  };
  const reads: { afterVersion: number; links: number }[] = [];
  const source: UserDeviceChainSource = {
    async loadPage(_userId, afterVersion) {
      const links: readonly UserDeviceStateLink[] = chain.links.slice(
        afterVersion,
        server.served,
      );
      reads.push({ afterVersion, links: links.length });
      const head = history[server.served - 1];
      return {
        head: head
          ? {
              stateHash: server.headHash ?? head.stateHashes.at(-1) ?? "",
              version: server.served,
            }
          : null,
        links,
      };
    },
  };
  /** A process that holds nothing in memory, over the same database. */
  const session = () =>
    createUserDeviceChainResolver(source, {
      checkpointStore: createSqliteUserDeviceChainCheckpointStore(
        () => execSql,
      ),
    }).resolveUserDeviceChain;
  /** Resolves in a new session and returns the reads that session made. */
  const resolveInNewSession = async () => {
    reads.length = 0;
    const progress = await session()(identity);
    return { progress, reads: [...reads] };
  };
  const at = (version: number) => {
    const progress = history[version - 1];
    if (!progress) throw new Error("no such version");
    return progress;
  };
  return { at, execSql, identity, reads, resolveInNewSession, server, session };
}

async function storedText(execSql: ExecSql): Promise<string | null> {
  const [row] = await execSql(
    "SELECT version, verified_progress AS stored FROM user_device_chain_checkpoints",
  );
  const stored = row ? Reflect.get(row, "stored") : null;
  return typeof stored === "string" ? stored : null;
}

function store(execSql: ExecSql, text: string | null) {
  return execSql(
    "UPDATE user_device_chain_checkpoints SET verified_progress = ?",
    [text],
  );
}

/**
 * The devices of the fixture's third state: one active since genesis, one
 * removed at version 3, and one added at version 2.
 */
function devicesOf(stored: UserDeviceChainProgress) {
  const active = stored.devices.find(
    (device) => device.addedVersion === 1 && device.removedVersion === null,
  );
  const removed = stored.devices.find(
    (device) => device.removedVersion !== null,
  );
  const addedLater = stored.devices.find((device) => device.addedVersion === 2);
  if (!active || !removed || !addedLater) throw new Error("no such device");
  return { active, addedLater, removed };
}

function binding(progress: UserDeviceChainProgress) {
  return {
    checkpoint: userDeviceStateCheckpoint(progress),
    rootRecoveryKeyFingerprint: progress.rootRecoveryKeyFingerprint,
    rootSigningKeyFingerprint: progress.rootSigningKeyFingerprint,
  };
}

test("a second session reads an unchanged chain as one page with no links", async () => {
  const peer = await createPeer("unchanged");

  const first = await peer.resolveInNewSession();
  expect(first.reads).toEqual([{ afterVersion: 0, links: 3 }]);
  expect(first.progress).toEqual(peer.at(3));
  expect(await storedText(peer.execSql)).toBe(encodeStoredChain(peer.at(3)));

  const second = await peer.resolveInNewSession();
  expect(second.reads).toEqual([{ afterVersion: 3, links: 0 }]);
  expect(second.progress).toEqual(peer.at(3));
});

test("a moved head verifies only the links past the stored chain and adopts them", async () => {
  const peer = await createPeer("moved");
  await peer.resolveInNewSession();

  peer.server.served = 5;
  const moved = await peer.resolveInNewSession();
  expect(moved.reads).toEqual([{ afterVersion: 3, links: 2 }]);
  expect(moved.progress).toEqual(peer.at(5));
  expect(await storedText(peer.execSql)).toBe(encodeStoredChain(peer.at(5)));

  const after = await peer.resolveInNewSession();
  expect(after.reads).toEqual([{ afterVersion: 5, links: 0 }]);
});

test("a stored chain that is not the checkpoint's is read again and replaced", async () => {
  const peer = await createPeer("unusable");
  await peer.resolveInNewSession();
  const good = encodeStoredChain(peer.at(3));
  const other = generateUserDeviceKeys();
  const edit = (change: (stored: UserDeviceChainProgress) => unknown) => {
    const stored: UserDeviceChainProgress = JSON.parse(good);
    return JSON.stringify(change(stored) ?? stored);
  };
  const unusable: Record<string, string | null> = {
    absent: null,
    truncated: good.slice(0, good.length / 2),
    "not JSON": "verified",
    "an older state of the chain": encodeStoredChain(peer.at(2)),
    "a device under another signing key": edit((stored) => {
      const [device] = stored.devices;
      if (!device) throw new Error("no device");
      Object.assign(device, {
        signingPublicKey: Buffer.from(
          other.signingKeyPair.signingPublicKey,
        ).toString("base64"),
      });
    }),
    "a removed device made active": edit((stored) => {
      for (const device of stored.devices) {
        Object.assign(device, { removedVersion: null });
      }
    }),
    "a head naming another key epoch": edit((stored) => {
      Object.assign(stored.head, { keyEpoch: 1 });
      return { ...stored, keyEpochs: stored.keyEpochs.slice(0, 1) };
    }),
    "a head signed at another time": edit((stored) => {
      Object.assign(stored.head, { signedAt: "2020-01-01T00:00:00.000Z" });
    }),
    "a field the type does not name": edit((stored) => ({
      ...stored,
      trusted: true,
    })),
    // What the head's hash does not cover must still be a chain's history.
    "a removed entry under an active device's id": edit((stored) => {
      const { active } = devicesOf(stored);
      return {
        ...stored,
        devices: [{ ...active, removedVersion: 2 }, ...stored.devices],
      };
    }),
    "a device removed after the head": edit((stored) => {
      Object.assign(devicesOf(stored).removed, { removedVersion: 4 });
    }),
    "a device removed by the state that added it": edit((stored) => {
      Object.assign(devicesOf(stored).removed, { removedVersion: 1 });
    }),
    "a device added after the head": edit((stored) => {
      Object.assign(devicesOf(stored).addedLater, { addedVersion: 4 });
    }),
    "a state hash held at two versions": edit((stored) => ({
      ...stored,
      stateHashes: [stored.stateHashes[2], ...stored.stateHashes.slice(1)],
    })),
    "a key epoch opened after the head": edit((stored) => {
      Object.assign(stored.keyEpochs[1] ?? {}, { openedVersion: 4 });
    }),
    "key epochs opened out of order": edit((stored) => {
      Object.assign(stored.keyEpochs[1] ?? {}, { openedVersion: 1 });
    }),
    "a first key epoch opened after genesis": edit((stored) => {
      Object.assign(stored.keyEpochs[0] ?? {}, { openedVersion: 2 });
    }),
    "more devices than a chain may hold": edit((stored) => {
      const { removed } = devicesOf(stored);
      const extra = Array.from({ length: 1025 }, () => ({
        ...removed,
        deviceId: crypto.randomUUID(),
      }));
      return { ...stored, devices: [...stored.devices, ...extra] };
    }),
  };
  const fullRead = JSON.stringify([{ afterVersion: 0, links: 3 }]);
  for (const [what, text] of Object.entries(unusable)) {
    await store(peer.execSql, text);
    const read = await peer.resolveInNewSession();
    // Compared as one line, so a failure names its case.
    expect(`${what}: ${JSON.stringify(read.reads)}`).toBe(
      `${what}: ${fullRead}`,
    );
    expect(read.progress).toEqual(peer.at(3));
    expect({ what, stored: await storedText(peer.execSql) }).toEqual({
      what,
      stored: good,
    });
    expect((await peer.resolveInNewSession()).reads).toEqual([
      { afterVersion: 3, links: 0 },
    ]);
  }
});

test("a stored chain that refuses honest links falls back to a full read", async () => {
  const peer = await createPeer("refuses");
  await peer.resolveInNewSession();
  // What the head's hash does not cover is taken on trust. Here the stored
  // chain claims epoch 1 used the key the fifth state opens epoch 3 with, so
  // it refuses that honest state as reusing a key.
  const reused = peer.at(5).keyEpochs[2];
  const stored: UserDeviceChainProgress = JSON.parse(
    encodeStoredChain(peer.at(3)),
  );
  if (!reused || !stored.keyEpochs[0]) throw new Error("no key epoch");
  Object.assign(stored.keyEpochs[0], {
    userEncryptionKeyFingerprint: reused.userEncryptionKeyFingerprint,
    userEncryptionPublicKey: reused.userEncryptionPublicKey,
  });
  expect(
    await restoreStoredChain(JSON.stringify(stored), binding(peer.at(3))),
  ).not.toBeNull();
  await store(peer.execSql, JSON.stringify(stored));

  peer.server.served = 5;
  const read = await peer.resolveInNewSession();
  expect(read.reads).toEqual([
    { afterVersion: 3, links: 2 },
    { afterVersion: 0, links: 5 },
  ]);
  expect(read.progress).toEqual(peer.at(5));
  expect(await storedText(peer.execSql)).toBe(encodeStoredChain(peer.at(5)));
});

test("rollback and equivocation are refused with a stored chain, which stays", async () => {
  const peer = await createPeer("refused");
  await peer.resolveInNewSession();
  const good = await storedText(peer.execSql);

  // A shorter chain, read again from genesis, is still behind the checkpoint.
  peer.server.served = 2;
  peer.reads.length = 0;
  expect(await refusalCodeOf(peer.session()(peer.identity))).toBe("rollback");
  expect(peer.reads).toEqual([
    { afterVersion: 3, links: 0 },
    { afterVersion: 0, links: 2 },
  ]);

  // No chain at all.
  peer.server.served = 0;
  expect(await refusalCodeOf(peer.session()(peer.identity))).toBe("rollback");

  // Another state at the checkpoint's version.
  peer.server.served = 3;
  peer.server.headHash = "f".repeat(64);
  expect(await refusalCodeOf(peer.session()(peer.identity))).toBe(
    "equivocation",
  );
  expect(await storedText(peer.execSql)).toBe(good);

  // The honest chain is still read as one empty page afterwards.
  peer.server.headHash = null;
  expect((await peer.resolveInNewSession()).reads).toEqual([
    { afterVersion: 3, links: 0 },
  ]);
});

test("the stored chain is written with its checkpoint and cleared without one", async () => {
  const peer = await createPeer("store");
  const checkpoints = createSqliteUserDeviceChainCheckpointStore(
    () => peer.execSql,
  );
  const scope = {
    identityTrustDomain: peer.identity.identityTrustDomain,
    rootRecoveryKeyFingerprint: peer.identity.encapsulationKeyFingerprint,
    rootSigningKeyFingerprint: peer.identity.signingKeyFingerprint,
    userId: peer.identity.userId,
  };
  const write = (progress: UserDeviceChainProgress, withChain: boolean) =>
    checkpoints.save({
      ...scope,
      ...userDeviceStateCheckpoint(progress),
      ...(withChain ? { progress } : {}),
    });
  const read = (withProgress: boolean) =>
    checkpoints.beginRead().loadStored(scope, { withProgress });

  // A checkpoint written alone asks for its chain, and takes it.
  await write(peer.at(3), false);
  expect(await read(false)).toEqual({
    checkpoint: userDeviceStateCheckpoint(peer.at(3)),
    needsProgress: true,
    progress: null,
  });
  await write(peer.at(3), true);
  expect(await read(true)).toEqual({
    checkpoint: userDeviceStateCheckpoint(peer.at(3)),
    needsProgress: false,
    progress: peer.at(3),
  });
  // A reader that holds the chain is told there is one without reading it.
  expect(await read(false)).toMatchObject({
    needsProgress: false,
    progress: null,
  });

  // A chain behind the checkpoint is not stored over the checkpoint's.
  await write(peer.at(2), true);
  expect(await storedText(peer.execSql)).toBe(encodeStoredChain(peer.at(3)));

  // An advance stores the new chain with it, or none.
  await write(peer.at(4), true);
  expect(await read(true)).toMatchObject({ progress: peer.at(4) });
  await write(peer.at(5), false);
  expect(await read(true)).toEqual({
    checkpoint: userDeviceStateCheckpoint(peer.at(5)),
    needsProgress: true,
    progress: null,
  });
});

test("a restored chain is bound to its user, root identity, and checkpoint", async () => {
  const peer = await createPeer("binding");
  const other = await createPeer("binding-other");
  const text = encodeStoredChain(peer.at(3));
  const bound = binding(peer.at(3));

  expect(await restoreStoredChain(text, bound)).toEqual(peer.at(3));
  expect(await restoreStoredChain(null, bound)).toBeNull();
  // Every state of a verified chain restores: genesis, an added device, a
  // removal that opens a key epoch, and what follows it.
  for (const version of [1, 2, 3, 4, 5]) {
    const verified = peer.at(version);
    expect(
      await restoreStoredChain(encodeStoredChain(verified), binding(verified)),
    ).toEqual(verified);
  }
  const refused = [
    binding(peer.at(2)),
    binding(peer.at(4)),
    binding(other.at(3)),
    { ...bound, rootSigningKeyFingerprint: "0".repeat(64) },
    { ...bound, rootRecoveryKeyFingerprint: "0".repeat(64) },
    {
      ...bound,
      checkpoint: { ...bound.checkpoint, stateHash: "0".repeat(64) },
    },
    {
      ...bound,
      checkpoint: { ...bound.checkpoint, userId: other.identity.userId },
    },
  ];
  for (const wrong of refused) {
    expect(await restoreStoredChain(text, wrong)).toBeNull();
  }
});
