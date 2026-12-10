import { beforeAll, expect, test } from "bun:test";
import {
  generateUserDeviceKeys,
  type KeyingVerificationCode,
  KeyingVerificationError,
  toFingerprint,
  type UserDeviceKeys,
  type UserDeviceStateLink,
  verifyUserDeviceChain,
} from "@tearleads/crypto";
import {
  createUserRoot,
  UserDeviceChainFixture,
} from "@tearleads/crypto/user-device-state-test-fixtures";
import { ProjectionDependencyUnavailableError } from "../shared/dependencyUnavailable";
import type { UserDeviceChainSource } from "./deviceChainExtension";
import {
  createDeviceSignerResolver,
  createUserDeviceChainResolver,
} from "./deviceSigners";
import { createTestTrustedUserIdentity } from "./testFixtures";
import type { TrustedUserIdentity } from "./types";

const laptop = generateUserDeviceKeys();
const phone = generateUserDeviceKeys();
const tablet = generateUserDeviceKeys();
const root = createUserRoot();
/** Laptop and phone at 1, tablet added at 2, phone removed at 3. */
let links: UserDeviceStateLink[];
let hashes: readonly string[];
let identity: TrustedUserIdentity;

beforeAll(async () => {
  const chain = new UserDeviceChainFixture(root);
  await chain.apply({ add: [laptop, phone] });
  await chain.apply({ add: [tablet], signer: laptop });
  await chain.apply({ remove: [phone], signer: laptop });
  links = chain.links;
  hashes = chain.verified.stateHashes;
  identity = createTestTrustedUserIdentity({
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
});

/**
 * A server holding `served`, in pages of `pageSize`, counting its reads.
 * `headHash` replaces the hash it announces for its head.
 */
function server(
  served: () => readonly UserDeviceStateLink[],
  pageSize = 100,
  headHash: () => string | null = () => null,
) {
  const reads: number[] = [];
  const source: UserDeviceChainSource = {
    async loadPage(_userId, afterVersion) {
      reads.push(afterVersion);
      const all = served();
      const head = all.at(-1);
      return {
        head: head
          ? {
              version: head.state.version,
              stateHash: headHash() ?? hashes[head.state.version - 1] ?? "",
            }
          : null,
        links: all.slice(afterVersion, afterVersion + pageSize),
      };
    },
  };
  const resolver = createUserDeviceChainResolver(source);
  return { reads, resolve: resolver.resolveDeviceSigner, resolver };
}

async function citation(device: UserDeviceKeys, version: number) {
  return {
    deviceId: device.deviceId,
    signingKeyFingerprint: await toFingerprint(
      device.signingKeyPair.signingPublicKey,
    ),
    stateHash: hashes[version - 1] ?? "",
  };
}

async function refusal(
  attempt: Promise<unknown>,
): Promise<KeyingVerificationCode> {
  const error = await attempt.then(
    () => null,
    (cause: unknown) => cause,
  );
  if (!(error instanceof KeyingVerificationError)) {
    throw new Error(`expected a verification refusal, got ${String(error)}`);
  }
  return error.code;
}

test("a device resolves for the states it was active in", async () => {
  const { reads, resolve } = server(() => links);
  await expect(resolve(identity, await citation(laptop, 3))).resolves.toEqual(
    laptop.signingKeyPair.signingPublicKey,
  );
  // Removed by the third state: what it signed before still resolves.
  await expect(resolve(identity, await citation(phone, 2))).resolves.toEqual(
    phone.signingKeyPair.signingPublicKey,
  );
  expect(await refusal(resolve(identity, await citation(phone, 3)))).toBe(
    "unauthorized",
  );
  // Added by the second state, so it signed nothing under the first.
  expect(await refusal(resolve(identity, await citation(tablet, 1)))).toBe(
    "unauthorized",
  );
  // One read verified the chain; every later citation is answered from it.
  expect(reads).toEqual([0]);
});

test("a citation must name the device its key belongs to", async () => {
  const { resolve } = server(() => links);
  const laptopAtThree = await citation(laptop, 3);
  expect(
    await refusal(
      resolve(identity, { ...laptopAtThree, deviceId: tablet.deviceId }),
    ),
  ).toBe("signer_mismatch");
  expect(
    await refusal(
      resolve(identity, {
        ...laptopAtThree,
        signingKeyFingerprint: "f".repeat(64),
      }),
    ),
  ).toBe("signer_mismatch");
});

test("a state the chain does not hold is no citation", async () => {
  const { reads, resolve } = server(() => links);
  const unknown = { ...(await citation(laptop, 3)), stateHash: "e".repeat(64) };
  expect(await refusal(resolve(identity, unknown))).toBe("missing_dependency");
  // Repeated unknown citations at the same verified head hit the negative cache.
  expect(await refusal(resolve(identity, unknown))).toBe("missing_dependency");
  expect(reads).toEqual([0]);
});

test("a user with no chain has no device signers", async () => {
  const { resolve } = server(() => []);
  expect(await refusal(resolve(identity, await citation(laptop, 1)))).toBe(
    "missing_dependency",
  );
});

test("a chain is read page by page and extended as it grows", async () => {
  let served = links.slice(0, 2);
  const { reads, resolve } = server(() => served, 1);
  await resolve(identity, await citation(tablet, 2));
  expect(reads).toEqual([0, 1]);
  served = links;
  // The third state is new to this resolver: it reads only what was added.
  await resolve(identity, await citation(laptop, 3));
  expect(reads).toEqual([0, 1, 2]);
});

test("a chain signed by another root is refused", async () => {
  const stranger = new UserDeviceChainFixture(
    createUserRoot(root.identity.userId),
  );
  const device = generateUserDeviceKeys();
  await stranger.apply({ add: [device] });
  const { resolve } = server(() => stranger.links);
  await expect(
    resolve(identity, {
      deviceId: device.deviceId,
      signingKeyFingerprint: await toFingerprint(
        device.signingKeyPair.signingPublicKey,
      ),
      stateHash: stranger.verified.stateHashes[0] ?? "",
    }),
  ).rejects.toBeInstanceOf(KeyingVerificationError);
});

test("a server that serves a shorter or different chain is refused", async () => {
  let served: readonly UserDeviceStateLink[] = links;
  const { resolve } = server(() => served);
  await resolve(identity, await citation(laptop, 3));
  const unknown = { ...(await citation(laptop, 3)), stateHash: "e".repeat(64) };

  served = links.slice(0, 2);
  expect(await refusal(resolve(identity, unknown))).toBe("rollback");
  served = [];
  expect(await refusal(resolve(identity, unknown))).toBe("equivocation");
  // What was verified still answers.
  await expect(resolve(identity, await citation(laptop, 3))).resolves.toEqual(
    laptop.signingKeyPair.signingPublicKey,
  );
});

test("a head that disagrees with the verified chain is refused", async () => {
  let announced: string | null = null;
  const { resolve } = server(
    () => links,
    100,
    () => announced,
  );
  const unknown = { ...(await citation(laptop, 3)), stateHash: "e".repeat(64) };
  // The links end at a state other than the head the page announced.
  announced = "d".repeat(64);
  expect(await refusal(resolve(identity, unknown))).toBe("equivocation");
  announced = null;
  await resolve(identity, await citation(laptop, 3));
  // Same length as the chain verified, another head.
  announced = "d".repeat(64);
  expect(await refusal(resolve(identity, unknown))).toBe("equivocation");
});

test("an unreachable server is not a refusal", async () => {
  const resolve = createDeviceSignerResolver({
    loadPage: async () => {
      throw new ProjectionDependencyUnavailableError("offline");
    },
  });
  await expect(
    resolve(identity, await citation(laptop, 1)),
  ).rejects.toBeInstanceOf(ProjectionDependencyUnavailableError);
});

test("a server that never reaches its head is unavailable", async () => {
  const resolve = createDeviceSignerResolver({
    loadPage: async () => ({
      head: { version: 9, stateHash: "a".repeat(64) },
      links: [],
    }),
  });
  await expect(
    resolve(identity, await citation(laptop, 1)),
  ).rejects.toBeInstanceOf(ProjectionDependencyUnavailableError);
});

test("citations arriving together verify the chain once", async () => {
  const { reads, resolve } = server(() => links);
  const keys = await Promise.all([
    resolve(identity, await citation(laptop, 3)),
    resolve(identity, await citation(phone, 1)),
    resolve(identity, await citation(tablet, 2)),
  ]);
  expect(keys).toEqual([
    laptop.signingKeyPair.signingPublicKey,
    phone.signingKeyPair.signingPublicKey,
    tablet.signingKeyPair.signingPublicKey,
  ]);
  expect(reads).toEqual([0]);
});

test("a failed read does not fail the read waiting behind it", async () => {
  let attempts = 0;
  const resolve = createDeviceSignerResolver({
    loadPage: async () => {
      attempts += 1;
      if (attempts === 1) {
        throw new ProjectionDependencyUnavailableError("offline");
      }
      return { head: { version: 3, stateHash: hashes[2] ?? "" }, links };
    },
  });
  const citations = [await citation(laptop, 3), await citation(tablet, 2)];
  const [first, second] = await Promise.allSettled(
    citations.map((cited) => resolve(identity, cited)),
  );
  expect(first).toMatchObject({ status: "rejected" });
  expect(second).toEqual({
    status: "fulfilled",
    value: tablet.signingKeyPair.signingPublicKey,
  });
});

test("a head may not shrink or change between the pages of one read", async () => {
  const heads = (second: { version: number; stateHash: string }) => {
    let page = 0;
    return createDeviceSignerResolver({
      loadPage: async (_userId, afterVersion) => {
        page += 1;
        return {
          head:
            page === 1 ? { version: 3, stateHash: hashes[2] ?? "" } : second,
          links: links.slice(afterVersion, afterVersion + 1),
        };
      },
    });
  };
  const wanted = await citation(laptop, 3);
  // The first page announced three states; the second says there are two.
  expect(
    await refusal(
      heads({ version: 2, stateHash: hashes[1] ?? "" })(identity, wanted),
    ),
  ).toBe("rollback");
  // Three states still, and another third state.
  expect(
    await refusal(
      heads({ version: 3, stateHash: "d".repeat(64) })(identity, wanted),
    ),
  ).toBe("equivocation");
  // The same head with another state, on a page that brings no links.
  let page = 0;
  const silent = createDeviceSignerResolver({
    loadPage: async (_userId, afterVersion) => {
      page += 1;
      return page === 1
        ? {
            head: { version: 3, stateHash: hashes[2] ?? "" },
            links: links.slice(afterVersion, afterVersion + 1),
          }
        : { head: { version: 3, stateHash: "d".repeat(64) }, links: [] };
    },
  });
  expect(await refusal(silent(identity, wanted))).toBe("equivocation");
  // A larger head is a chain that grew; links that never reach it leave
  // the read unfinished, which is not a refusal.
  await expect(
    heads({ version: 9, stateHash: "d".repeat(64) })(identity, wanted),
  ).rejects.toBeInstanceOf(ProjectionDependencyUnavailableError);
});

test("a chain verified under one root is not held for another", async () => {
  const { reads, resolve } = server(() => links);
  await resolve(identity, await citation(laptop, 3));
  // The same user under another trusted root: the held chain is not its.
  const other = createUserRoot(root.identity.userId);
  const replaced = createTestTrustedUserIdentity({
    encapsulationKeyFingerprint: await toFingerprint(
      other.identity.rootRecoveryPublicKey,
    ),
    encapsulationPublicKey: other.identity.rootRecoveryPublicKey,
    signingKeyFingerprint: await toFingerprint(
      other.identity.rootSigningPublicKey,
    ),
    signingPublicKey: other.identity.rootSigningPublicKey,
    userId: root.identity.userId,
  });
  await expect(
    resolve(replaced, await citation(laptop, 3)),
  ).rejects.toBeInstanceOf(KeyingVerificationError);
  // It was read again from the start, and refused for its root.
  expect(reads).toEqual([0, 0]);
});

test("seedChain serves verified state without network reads and rejects mismatched roots or equivocation", async () => {
  const { reads, resolver } = server(() => links);
  const firstVerified = await verifyUserDeviceChain({
    identity: root.identity,
    links: links.slice(0, 1),
  });
  if (!firstVerified.ok) throw firstVerified.error;
  const genesisProgress = firstVerified.value;

  // Seeding valid genesis progress answers v1 citations without hitting the server.
  resolver.seedChain(identity, genesisProgress);
  expect(
    await resolver.resolveDeviceSigner(identity, await citation(phone, 1)),
  ).toEqual(phone.signingKeyPair.signingPublicKey);
  expect(reads).toEqual([]);

  // Mismatched userId, rootSigningKeyFingerprint, or rootRecoveryKeyFingerprint is refused with object_mismatch.
  const expectSeedErrorCode = (
    fn: () => void,
    code: KeyingVerificationCode,
  ) => {
    try {
      fn();
      throw new Error(`expected KeyingVerificationError(${code})`);
    } catch (error) {
      expect(error).toBeInstanceOf(KeyingVerificationError);
      expect((error as KeyingVerificationError).code).toBe(code);
    }
  };
  expectSeedErrorCode(
    () =>
      resolver.seedChain(identity, {
        ...genesisProgress,
        userId: crypto.randomUUID(),
      }),
    "object_mismatch",
  );
  expectSeedErrorCode(
    () =>
      resolver.seedChain(identity, {
        ...genesisProgress,
        rootSigningKeyFingerprint: "f".repeat(64),
      }),
    "object_mismatch",
  );
  expectSeedErrorCode(
    () =>
      resolver.seedChain(identity, {
        ...genesisProgress,
        rootRecoveryKeyFingerprint: "f".repeat(64),
      }),
    "object_mismatch",
  );

  // Equivocating same-version or longer seed with a different prefix hash is refused with equivocation.
  expectSeedErrorCode(
    () =>
      resolver.seedChain(identity, {
        ...genesisProgress,
        stateHashes: ["e".repeat(64)],
      }),
    "equivocation",
  );
  expectSeedErrorCode(
    () =>
      resolver.seedChain(identity, {
        ...genesisProgress,
        head: { ...genesisProgress.head, version: 2 },
        stateHashes: ["e".repeat(64), "f".repeat(64)],
      }),
    "equivocation",
  );
});

test("a seed arriving during an in-flight read detects server denial and equivocation", async () => {
  const firstVerified = await verifyUserDeviceChain({
    identity: root.identity,
    links: links.slice(0, 1),
  });
  if (!firstVerified.ok) throw firstVerified.error;
  const genesisProgress = firstVerified.value;

  let markStarted!: () => void;
  const loadStarted = new Promise<void>((resolve) => {
    markStarted = resolve;
  });
  let releaseLoad!: () => void;
  const loadGate = new Promise<void>((resolve) => {
    releaseLoad = resolve;
  });
  const resolver = createUserDeviceChainResolver({
    async loadPage() {
      markStarted();
      await loadGate;
      return { head: null, links: [] };
    },
  });
  // Start a network read, wait until `loadPage` is actually in flight, then seed.
  const pendingRead = resolver.resolveUserDeviceChain(identity);
  await loadStarted;
  resolver.seedChain(identity, genesisProgress);
  releaseLoad();
  // Server denying a chain that was seeded is equivocation.
  expect(await refusal(pendingRead)).toBe("equivocation");
});
