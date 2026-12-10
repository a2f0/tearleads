import { expect, test } from "bun:test";
import {
  generateUserDeviceKeys,
  KeyingVerificationError,
  toFingerprint,
} from "@tearleads/crypto";
import {
  createUserRoot,
  UserDeviceChainFixture,
} from "@tearleads/crypto/user-device-state-test-fixtures";
import { createTestExecSql } from "@tearleads/test-utils";
import type { UserDeviceChainSource } from "./deviceChainExtension";
import { createUserDeviceChainResolver } from "./deviceSigners";
import { createTestTrustedUserIdentity } from "./testFixtures";
import { createSqliteUserDeviceChainCheckpointStore } from "./userDeviceChainCheckpointStore";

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

test("null execSql and mid-read scope switches never leave a chain un-checkpointed or write to the wrong database", async () => {
  const db1 = await createTestExecSql("peer-cp-scope-db1");
  const db2 = await createTestExecSql("peer-cp-scope-db2");
  try {
    const root = createUserRoot();
    const laptop = generateUserDeviceKeys();
    const phone = generateUserDeviceKeys();
    const chain = new UserDeviceChainFixture(root);
    await chain.apply({ add: [laptop, phone] });
    await chain.apply({ remove: [phone], signer: laptop });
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

    let activeExecSql: typeof db1.execSql | null = null;
    let scopeGen = 1;
    const checkpointStore = createSqliteUserDeviceChainCheckpointStore(
      () => activeExecSql,
      () => scopeGen,
    );
    const gate = Promise.withResolvers<void>();
    const readStarted = Promise.withResolvers<void>();
    let holdNext = false;
    const source: UserDeviceChainSource = {
      async loadPage(_userId, afterVersion) {
        if (holdNext) {
          holdNext = false;
          readStarted.resolve();
          await gate.promise;
        }
        return {
          head: {
            stateHash: chain.verified.stateHashes.at(-1) ?? "",
            version: 2,
          },
          links: chain.links.slice(afterVersion),
        };
      },
    };
    const resolver = createUserDeviceChainResolver(source, { checkpointStore });
    const cpScope = {
      identityTrustDomain: identity.identityTrustDomain,
      rootRecoveryKeyFingerprint: identity.encapsulationKeyFingerprint,
      rootSigningKeyFingerprint: identity.signingKeyFingerprint,
      userId: identity.userId,
    };

    // 1. Read while execSql is null returns verified chain without caching it un-checkpointed.
    expect(
      (await resolver.resolveUserDeviceChain(identity))?.head.version,
    ).toBe(2);
    activeExecSql = db1.execSql;
    expect(await checkpointStore.load(cpScope)).toBeNull();
    // Next read once db1 is ready persists the checkpoint into db1.
    expect(
      (await resolver.resolveUserDeviceChain(identity))?.head.version,
    ).toBe(2);
    expect((await checkpointStore.load(cpScope))?.version).toBe(2);

    // 2. Mid-read scope/DB switch from db1 -> db2 must NOT write into db2, and
    //    a subsequent read in db2 must still persist db2's own checkpoint!
    holdNext = true;
    const inFlight = resolver.resolveUserDeviceChain(identity, {
      refresh: true,
    });
    await readStarted.promise;
    activeExecSql = db2.execSql;
    scopeGen = 2;
    gate.resolve();
    await inFlight;
    expect(await checkpointStore.load(cpScope)).toBeNull();
    expect(
      (await resolver.resolveUserDeviceChain(identity))?.head.version,
    ).toBe(2);
    expect((await checkpointStore.load(cpScope))?.version).toBe(2);
    // 3. seedChain followed by resolveUserDeviceChain persists the checkpoint
    //    locally with zero redundant network reads.
    const db3 = await createTestExecSql("peer-cp-seed-db3");
    try {
      let networkReads = 0;
      const seedStore = createSqliteUserDeviceChainCheckpointStore(
        () => db3.execSql,
      );
      const seedResolver = createUserDeviceChainResolver(
        {
          async loadPage() {
            networkReads += 1;
            return { head: null, links: [] };
          },
        },
        { checkpointStore: seedStore },
      );
      seedResolver.seedChain(identity, chain.verified);
      expect(
        (await seedResolver.resolveUserDeviceChain(identity))?.head.version,
      ).toBe(2);
      expect(networkReads).toBe(0);
      expect((await seedStore.load(cpScope))?.version).toBe(2);
    } finally {
      db3.close();
    }
  } finally {
    db1.close();
    db2.close();
  }
});
