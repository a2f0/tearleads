import { beforeAll, expect, test } from "bun:test";
import {
  generateUserDeviceKeys,
  toFingerprint,
  type UserDeviceStateLink,
} from "@tearleads/crypto";
import {
  createUserRoot,
  UserDeviceChainFixture,
} from "@tearleads/crypto/user-device-state-test-fixtures";
import type { UserDeviceChainSource } from "./deviceChainExtension";
import { scopeDeviceChainOperation } from "./deviceChainOperation";
import { createUserDeviceChainResolver } from "./deviceSigners";
import { createTestTrustedUserIdentity } from "./testFixtures";
import type {
  TrustedUserIdentity,
  TrustedUserIdentityResolver,
  UserDeviceChainResolveOptions,
  UserDeviceChainResolver,
} from "./types";

const root = createUserRoot();
/** One device at 1, a second added at 2. */
let links: UserDeviceStateLink[];
let hashes: readonly string[];
let identity: TrustedUserIdentity;

beforeAll(async () => {
  const laptop = generateUserDeviceKeys();
  const chain = new UserDeviceChainFixture(root);
  await chain.apply({ add: [laptop] });
  await chain.apply({ add: [generateUserDeviceKeys()], signer: laptop });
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

/** A server holding the first `length()` links, recording each read. */
function server(length: () => number) {
  const reads: number[] = [];
  const source: UserDeviceChainSource = {
    async loadPage(_userId, afterVersion) {
      reads.push(afterVersion);
      const served = links.slice(0, length());
      const head = served.at(-1);
      return {
        head: head
          ? {
              version: head.state.version,
              stateHash: hashes[head.state.version - 1] ?? "",
            }
          : null,
        links: served.slice(afterVersion),
      };
    },
  };
  const { resolveUserDeviceChain } = createUserDeviceChainResolver(source);
  const read = async (options?: UserDeviceChainResolveOptions) =>
    (await resolveUserDeviceChain(identity, options))?.head.version ?? null;
  return { read, reads };
}

test("one operation reads a chain's head from the server once", async () => {
  const { read, reads } = server(() => 1);
  const operation = {};

  // The first requirement is the operation's read of the server.
  expect(await read({ operation, refresh: true })).toBe(1);
  expect(reads).toEqual([0]);
  // Later requirements of the same operation are answered by it.
  expect(await read({ operation, refresh: true })).toBe(1);
  expect(await read({ operation, refresh: true })).toBe(1);
  expect(reads).toEqual([0]);

  // Without an operation every requirement reads the server, as before.
  expect(await read({ refresh: true })).toBe(1);
  expect(await read({ refresh: true })).toBe(1);
  expect(reads).toEqual([0, 1, 1]);
});

test("a first read of a chain answers the operation's later requirement", async () => {
  const { read, reads } = server(() => 1);
  const operation = {};

  expect(await read({ operation })).toBe(1);
  expect(await read({ operation, refresh: true })).toBe(1);
  expect(reads).toEqual([0]);
});

test("a chain another operation read is still checked once", async () => {
  const { read, reads } = server(() => 1);
  expect(await read({ operation: {}, refresh: true })).toBe(1);
  const operation = {};

  // Held from before this operation began: not fresh for it.
  expect(await read({ operation })).toBe(1);
  expect(reads).toEqual([0]);
  expect(await read({ operation, refresh: true })).toBe(1);
  expect(await read({ operation, refresh: true })).toBe(1);
  expect(reads).toEqual([0, 1]);
});

test("a retry is a new operation and sees a head that moved", async () => {
  let length = 1;
  const { read, reads } = server(() => length);
  const attempt = {};
  expect(await read({ operation: attempt, refresh: true })).toBe(1);

  // The user's chain moves; the attempt keeps what it read.
  length = 2;
  expect(await read({ operation: attempt, refresh: true })).toBe(1);
  // The retry reads the server again and wraps to the new head.
  expect(await read({ operation: {}, refresh: true })).toBe(2);
  expect(reads).toEqual([0, 1]);
});

test("requirements raised together share the operation's read", async () => {
  const { read, reads } = server(() => 2);
  const operation = {};

  expect(
    await Promise.all([
      read({ operation, refresh: true }),
      read({ operation, refresh: true }),
      read({ operation, refresh: true }),
    ]),
  ).toEqual([2, 2, 2]);
  expect(reads).toEqual([0]);
});

test("a scoped resolver gives every chain read one operation", async () => {
  const seen: (UserDeviceChainResolveOptions | undefined)[] = [];
  const resolver: TrustedUserIdentityResolver = Object.assign(
    async () => identity,
    {
      deviceSigner: async () => new Uint8Array(),
      userDeviceChain: (async (_identity, options) => {
        seen.push(options);
        return null;
      }) satisfies UserDeviceChainResolver,
    },
  );

  const first = scopeDeviceChainOperation(resolver);
  await first.userDeviceChain?.(identity, { refresh: true });
  await first.userDeviceChain?.(identity);
  const second = scopeDeviceChainOperation(resolver);
  await second.userDeviceChain?.(identity, { stateHash: "state" });

  expect(seen[0]).toMatchObject({ refresh: true });
  expect(seen[0]?.operation).toBeDefined();
  expect(seen[1]?.operation).toBe(seen[0]?.operation);
  expect(seen[2]).toMatchObject({ stateHash: "state" });
  expect(seen[2]?.operation).not.toBe(seen[0]?.operation);
  // The identity and signer readers are the resolver's own.
  expect(await first(identity.userId)).toBe(identity);
  expect(first.deviceSigner).toBe(resolver.deviceSigner);

  // A resolver that cannot read chains has nothing to scope.
  const bare: TrustedUserIdentityResolver = async () => identity;
  expect(scopeDeviceChainOperation(bare)).toBe(bare);
});
