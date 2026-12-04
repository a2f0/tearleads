import { expect, test } from "bun:test";
import {
  authorUserDeviceState,
  generateUserDeviceKeys,
  KeyingVerificationError,
  toFingerprint,
  type UserDeviceStateLink,
  verifyUserDeviceChain,
} from "@tearleads/crypto";
import {
  createUserRoot,
  UserDeviceChainFixture,
} from "@tearleads/crypto/user-device-state-test-fixtures";
import { createTestExecSql } from "@tearleads/test-utils";
import {
  createUserDeviceChainResolver,
  type UserDeviceChainSource,
} from "./deviceSigners";
import { createTestTrustedUserIdentity } from "./testFixtures";
import { createSqliteUserDeviceChainCheckpointStore } from "./userDeviceChainCheckpointStore";

async function buildPeerChainFixture(versionCount: 2 | 3 | 4 = 3) {
  const root = createUserRoot();
  const laptop = generateUserDeviceKeys();
  const phone = generateUserDeviceKeys();
  const tablet = generateUserDeviceKeys();
  const chain = new UserDeviceChainFixture(root);
  await chain.apply({ add: [laptop, phone] });
  await chain.apply({ add: [tablet], signer: laptop });
  if (versionCount >= 3) {
    await chain.apply({ remove: [phone], signer: laptop });
  }
  if (versionCount >= 4) {
    const spare = generateUserDeviceKeys();
    await chain.apply({ add: [spare], signer: laptop });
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
  return { chain, identity, laptop, phone, root, tablet };
}

function makeChainSource(
  getServed: (userId: string) => {
    readonly hashes: readonly string[];
    readonly links: readonly UserDeviceStateLink[];
  },
) {
  const reads: Array<{ afterVersion: number; userId: string }> = [];
  const source: UserDeviceChainSource = {
    async loadPage(userId, afterVersion) {
      reads.push({ afterVersion, userId });
      const { hashes, links } = getServed(userId);
      const head = links.at(-1);
      return {
        head: head
          ? {
              stateHash: hashes[head.state.version - 1] ?? "",
              version: head.state.version,
            }
          : null,
        links: links.slice(afterVersion),
      };
    },
  };
  return { reads, source };
}

test("persisted peer device-chain checkpoints refuse rollback, erasure, and equivocation across restarts", async () => {
  const { close, execSql } = await createTestExecSql(
    "peer-device-chain-checkpoints-restart",
  );
  try {
    const checkpointStore = createSqliteUserDeviceChainCheckpointStore(
      () => execSql,
    );
    const sharedRoot = createUserRoot();
    const sharedLaptop = generateUserDeviceKeys();
    const sharedPhone = generateUserDeviceKeys();
    const sharedTablet = generateUserDeviceKeys();
    const branchA = new UserDeviceChainFixture(sharedRoot);
    await branchA.apply({ add: [sharedLaptop, sharedPhone] });
    await branchA.apply({ add: [sharedTablet], signer: sharedLaptop });
    const v2Links = [...branchA.links];
    const v2Progress = branchA.verified;
    const v2Secrets = [...branchA.secrets];
    const sharedIdentity = createTestTrustedUserIdentity({
      encapsulationKeyFingerprint: await toFingerprint(
        sharedRoot.identity.rootRecoveryPublicKey,
      ),
      encapsulationPublicKey: sharedRoot.identity.rootRecoveryPublicKey,
      signingKeyFingerprint: await toFingerprint(
        sharedRoot.identity.rootSigningPublicKey,
      ),
      signingPublicKey: sharedRoot.identity.rootSigningPublicKey,
      userId: sharedRoot.identity.userId,
    });
    // Branch A removes phone at v3, then adds a spare at v4.
    await branchA.apply({ remove: [sharedPhone], signer: sharedLaptop });
    const spareA = generateUserDeviceKeys();
    await branchA.apply({ add: [spareA], signer: sharedLaptop });
    // Branch B adds a different device at v3 off the exact same v2 state (equivocation!).
    const spareB = generateUserDeviceKeys();
    const forkV3 = await authorUserDeviceState({
      addDevices: [
        {
          deviceId: spareB.deviceId,
          encapsulationPublicKey: spareB.encapsulationKeyPair.publicKey,
          label: "fork-device",
          signingPublicKey: spareB.signingKeyPair.signingPublicKey,
        },
      ],
      signer: branchA.signerFor(sharedLaptop),
      identity: sharedRoot.identity,
      keyEpochSecrets: v2Secrets,
      progress: v2Progress,
      removeDeviceIds: [],
      signedAt: branchA.nextSignedAt(),
    });
    const branchBLinks = [...v2Links, forkV3.bundle.link];
    const branchBVerified = await verifyUserDeviceChain({
      identity: sharedRoot.identity,
      links: branchBLinks,
    });
    if (!branchBVerified.ok) throw branchBVerified.error;
    const branchBHashes = branchBVerified.value.stateHashes;

    // 1. First session verifies branch A through v3 and persists the checkpoint.
    let servedLinks: readonly UserDeviceStateLink[] = branchA.links.slice(0, 3);
    let servedHashes: readonly string[] = branchA.verified.stateHashes.slice(
      0,
      3,
    );
    const { source } = makeChainSource(() => ({
      hashes: servedHashes,
      links: servedLinks,
    }));
    const resolver1 = createUserDeviceChainResolver(source, {
      checkpointStore,
    });
    const verified1 = await resolver1.resolveUserDeviceChain(sharedIdentity);
    expect(verified1?.head.version).toBe(3);

    // 2. Fresh resolver (simulated restart): rolled-back server (v2) is refused.
    servedLinks = branchA.links.slice(0, 2);
    servedHashes = branchA.verified.stateHashes.slice(0, 2);
    const resolverRollback = createUserDeviceChainResolver(source, {
      checkpointStore,
    });
    await expect(
      resolverRollback.resolveUserDeviceChain(sharedIdentity),
    ).rejects.toMatchObject({
      code: "rollback",
      name: KeyingVerificationError.name,
    });

    // 3. Fresh resolver: wiped server (head: null) is refused as rollback.
    servedLinks = [];
    servedHashes = [];
    const resolverWiped = createUserDeviceChainResolver(source, {
      checkpointStore,
    });
    await expect(
      resolverWiped.resolveUserDeviceChain(sharedIdentity),
    ).rejects.toMatchObject({
      code: "rollback",
      name: KeyingVerificationError.name,
    });

    // 4. Fresh resolver: equivocating branch B at v3 is refused as equivocation.
    servedLinks = branchBLinks;
    servedHashes = branchBHashes;
    const resolverEquivocation = createUserDeviceChainResolver(source, {
      checkpointStore,
    });
    await expect(
      resolverEquivocation.resolveUserDeviceChain(sharedIdentity),
    ).rejects.toMatchObject({
      code: "equivocation",
      name: KeyingVerificationError.name,
    });

    // 5. Fresh resolver: honest branch A extended to v4 succeeds and advances checkpoint.
    servedLinks = branchA.links;
    servedHashes = branchA.verified.stateHashes;
    const resolverExtend = createUserDeviceChainResolver(source, {
      checkpointStore,
    });
    const verified4 =
      await resolverExtend.resolveUserDeviceChain(sharedIdentity);
    expect(verified4?.head.version).toBe(4);
    const saved = await checkpointStore.load({
      identityTrustDomain: sharedIdentity.identityTrustDomain,
      rootRecoveryKeyFingerprint: sharedIdentity.encapsulationKeyFingerprint,
      rootSigningKeyFingerprint: sharedIdentity.signingKeyFingerprint,
      userId: sharedIdentity.userId,
    });
    expect(saved).toEqual({
      stateHash: branchA.verified.stateHashes[3] ?? "",
      userId: sharedIdentity.userId,
      version: 4,
    });

    // 6. Substituted/staged attacker root keys for the SAME userId cannot poison
    //    the honest identity's checkpoint: an attacker chain at v3 leaves a
    //    separate root-keyed checkpoint, and a fresh honest identity for that
    //    same userId still resolves its v1 chain cleanly.
    const honestUserId = crypto.randomUUID();
    const attackerRoot = createUserRoot(honestUserId);
    const honestRoot = createUserRoot(honestUserId);
    const attackerChain = new UserDeviceChainFixture(attackerRoot);
    const attackerDev1 = generateUserDeviceKeys();
    const attackerDev2 = generateUserDeviceKeys();
    await attackerChain.apply({ add: [attackerDev1] });
    await attackerChain.apply({ add: [attackerDev2], signer: attackerDev1 });
    await attackerChain.apply({ remove: [attackerDev2], signer: attackerDev1 });
    const honestChain = new UserDeviceChainFixture(honestRoot);
    await honestChain.apply({ add: [generateUserDeviceKeys()] });

    const attackerCandidate = createTestTrustedUserIdentity({
      encapsulationKeyFingerprint: await toFingerprint(
        attackerRoot.identity.rootRecoveryPublicKey,
      ),
      encapsulationPublicKey: attackerRoot.identity.rootRecoveryPublicKey,
      signingKeyFingerprint: await toFingerprint(
        attackerRoot.identity.rootSigningPublicKey,
      ),
      signingPublicKey: attackerRoot.identity.rootSigningPublicKey,
      userId: honestUserId,
    });
    const honestCandidate = createTestTrustedUserIdentity({
      encapsulationKeyFingerprint: await toFingerprint(
        honestRoot.identity.rootRecoveryPublicKey,
      ),
      encapsulationPublicKey: honestRoot.identity.rootRecoveryPublicKey,
      signingKeyFingerprint: await toFingerprint(
        honestRoot.identity.rootSigningPublicKey,
      ),
      signingPublicKey: honestRoot.identity.rootSigningPublicKey,
      userId: honestUserId,
    });

    // Dishonest server serves attacker's v3 chain during staged admission.
    servedLinks = attackerChain.links;
    servedHashes = attackerChain.verified.stateHashes;
    const stagedResolver = createUserDeviceChainResolver(source, {
      checkpointStore,
    });
    expect(
      (await stagedResolver.resolveUserDeviceChain(attackerCandidate))?.head
        .version,
    ).toBe(3);

    // Corrected retry with the honest root identity resolves its v1 chain cleanly!
    servedLinks = honestChain.links;
    servedHashes = honestChain.verified.stateHashes;
    const honestResolver = createUserDeviceChainResolver(source, {
      checkpointStore,
    });
    expect(
      (await honestResolver.resolveUserDeviceChain(honestCandidate))?.head
        .version,
    ).toBe(1);
  } finally {
    close();
  }
});

test("bounded LRU cache evicts oldest chains while preserving durable checkpoint rollback protection", async () => {
  const { close, execSql } = await createTestExecSql(
    "peer-device-chain-lru-eviction",
  );
  try {
    const peerA = await buildPeerChainFixture(3);
    const peerB = await buildPeerChainFixture(2);
    const peerC = await buildPeerChainFixture(2);
    const checkpointStore = createSqliteUserDeviceChainCheckpointStore(
      () => execSql,
    );

    let rollbackPeerA = false;
    const byUser = new Map([
      [peerA.identity.userId, peerA.chain],
      [peerB.identity.userId, peerB.chain],
      [peerC.identity.userId, peerC.chain],
    ]);
    const { reads, source } = makeChainSource((userId) => {
      const chain = byUser.get(userId);
      if (!chain) return { hashes: [], links: [] };
      if (rollbackPeerA && userId === peerA.identity.userId) {
        return {
          hashes: chain.verified.stateHashes.slice(0, 2),
          links: chain.links.slice(0, 2),
        };
      }
      return { hashes: chain.verified.stateHashes, links: chain.links };
    });

    const resolver = createUserDeviceChainResolver(source, {
      checkpointStore,
      maxCachedChains: 2,
    });

    await resolver.resolveUserDeviceChain(peerA.identity);
    await resolver.resolveUserDeviceChain(peerB.identity);
    // Touching peerA makes peerB the least-recently-used entry.
    await resolver.resolveUserDeviceChain(peerA.identity);
    expect(reads).toHaveLength(2);

    // Loading peerC evicts peerB (not peerA!).
    await resolver.resolveUserDeviceChain(peerC.identity);
    expect(reads).toHaveLength(3);
    // peerA is still cached (0 new reads); touch peerC so peerA becomes oldest,
    // then reload peerB (+1 read), which evicts peerA from the 2-entry cache.
    await resolver.resolveUserDeviceChain(peerA.identity);
    expect(reads).toHaveLength(3);
    await resolver.resolveUserDeviceChain(peerC.identity);
    await resolver.resolveUserDeviceChain(peerB.identity);
    expect(reads).toHaveLength(4);
    // Now peerA is evicted (cache holds peerC, peerB). A rolled-back server for
    // peerA must STILL be refused using the durable SQLite checkpoint.
    rollbackPeerA = true;
    await expect(
      resolver.resolveUserDeviceChain(peerA.identity),
    ).rejects.toMatchObject({
      code: "rollback",
      name: KeyingVerificationError.name,
    });
  } finally {
    close();
  }
});

test("negative cache suppresses repeated fetches for unknown stateHash within TTL and clears on TTL expiry, advance, or refresh", async () => {
  const peer = await buildPeerChainFixture(3);
  let servedCount = 2;
  let nowMs = 1_000;
  const { reads, source } = makeChainSource(() => ({
    hashes: peer.chain.verified.stateHashes.slice(0, servedCount),
    links: peer.chain.links.slice(0, servedCount),
  }));
  const resolver = createUserDeviceChainResolver(source, {
    negativeTtlMs: 30_000,
    now: () => nowMs,
  });
  const v3Hash = peer.chain.verified.stateHashes[2] ?? "";
  const bogusHash = "f".repeat(64);

  // Initial load reaches v2.
  const initial = await resolver.resolveUserDeviceChain(peer.identity);
  expect(initial?.head.version).toBe(2);
  expect(reads).toHaveLength(1);

  // Unknown stateHash fetches once to confirm server is still at v2, then caches the miss.
  await resolver.resolveUserDeviceChain(peer.identity, {
    stateHash: bogusHash,
  });
  expect(reads).toHaveLength(2);
  await resolver.resolveUserDeviceChain(peer.identity, {
    stateHash: bogusHash,
  });
  await resolver.resolveUserDeviceChain(peer.identity, {
    stateHash: bogusHash,
  });
  expect(reads).toHaveLength(2);

  // Even v3Hash asked while server only serves v2 gets negative-cached at headVersion 2.
  await resolver.resolveUserDeviceChain(peer.identity, { stateHash: v3Hash });
  expect(reads).toHaveLength(3);
  await resolver.resolveUserDeviceChain(peer.identity, { stateHash: v3Hash });
  expect(reads).toHaveLength(3);

  // Once the negative-cache TTL elapses, a lagging server view that caught up
  // to v3 is re-probed automatically without requiring an explicit refresh.
  servedCount = 3;
  nowMs += 30_001;
  const caughtUp = await resolver.resolveUserDeviceChain(peer.identity, {
    stateHash: v3Hash,
  });
  expect(caughtUp?.head.version).toBe(3);
  expect(caughtUp?.stateHashes).toContain(v3Hash);
  expect(reads).toHaveLength(4);

  // Advancing to v3 cleared the v2 negative cache, so bogusHash probes once at
  // v3 before caching the v3 miss (and explicit refresh still bypasses cache).
  await resolver.resolveUserDeviceChain(peer.identity, {
    stateHash: bogusHash,
  });
  expect(reads).toHaveLength(5);
  await resolver.resolveUserDeviceChain(peer.identity, {
    stateHash: bogusHash,
  });
  expect(reads).toHaveLength(5);

  await resolver.resolveUserDeviceChain(peer.identity, { refresh: true });
  expect(reads).toHaveLength(6);
});

test("checkpoint store enforces monotonic persistence, refuses same-version equivocation, and preserves a concurrent higher version", async () => {
  const { close, execSql } = await createTestExecSql(
    "peer-device-chain-checkpoint-store-direct",
  );
  try {
    const store = createSqliteUserDeviceChainCheckpointStore(() => execSql);
    const scope = {
      identityTrustDomain: "https://api.example.test",
      rootRecoveryKeyFingerprint: "r".repeat(64),
      rootSigningKeyFingerprint: "s".repeat(64),
      userId: crypto.randomUUID(),
    };
    const hashV2 = "2".repeat(64);
    const hashV3 = "3".repeat(64);
    const conflictingHashV3 = "e".repeat(64);

    await store.save({ ...scope, stateHash: hashV2, version: 2 });
    await store.save({ ...scope, stateHash: hashV3, version: 3 });
    // Same version + same hash is idempotent.
    await store.save({ ...scope, stateHash: hashV3, version: 3 });
    // Same version + different hash refuses equivocation.
    await expect(
      store.save({ ...scope, stateHash: conflictingHashV3, version: 3 }),
    ).rejects.toMatchObject({
      code: "equivocation",
      name: KeyingVerificationError.name,
    });
    // A concurrent stale write (older version than stored) is a non-regressing no-op.
    await store.save({ ...scope, stateHash: hashV2, version: 2 });
    expect(await store.load(scope)).toEqual({
      stateHash: hashV3,
      userId: scope.userId,
      version: 3,
    });
  } finally {
    close();
  }
});
