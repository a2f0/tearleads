import { beforeAll, expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import { userDeviceStates, users } from "@tearleads/api-shared/schema";
import { generateUserDeviceKeys, toFingerprint } from "@tearleads/crypto";
import { createTestUser } from "@tearleads/test-utils";
import { isRootIdentityDetailResponse } from "@tearleads/validators/response";
import { eq } from "drizzle-orm";
import invariant from "invariant";
import { grantTestRootAccess } from "../../../test/helpers/auth/rootOperator";
import { commitDeviceChange } from "../../../test/helpers/auth/userDeviceChain";
import { registerAndAuthenticate } from "../../../test/helpers/registerUser";
import { routeApp } from "../../routeApp";

const root = createTestUser();
const member = createTestUser();

async function fetchDeviceChain(userId: string) {
  const response = await routeApp.request(`/root/identities/${userId}`, {
    headers: { Authorization: `Bearer ${root.token}` },
  });
  expect(response.status).toBe(200);
  const body: unknown = await response.json();
  invariant(isRootIdentityDetailResponse(body), "expected identity detail");
  return body.deviceChain;
}

function jsonByteLength(value: unknown): number {
  return value === null ? 0 : Buffer.byteLength(JSON.stringify(value));
}

/** The compact JSON bytes of what the chain stores, measured in JavaScript. */
async function storedChainBytes(userId: string): Promise<number> {
  const rows = await db
    .select({
      keyEnvelopes: userDeviceStates.keyEnvelopes,
      sealedUserKeyring: userDeviceStates.sealedUserKeyring,
      state: userDeviceStates.state,
    })
    .from(userDeviceStates)
    .where(eq(userDeviceStates.userId, userId));
  return rows.reduce(
    (total, row) =>
      total +
      jsonByteLength(row.state) +
      jsonByteLength(row.keyEnvelopes) +
      jsonByteLength(row.sealedUserKeyring),
    0,
  );
}

beforeAll(async () => {
  await registerAndAuthenticate(root);
  await registerAndAuthenticate(member);
  await grantTestRootAccess(root);
});

async function expectDeviceChain(
  label: string,
  expected: {
    readonly activeDeviceCount: number;
    readonly keyEpoch: number;
    readonly length: number;
    readonly removedDeviceCount: number;
  },
) {
  const chain = await fetchDeviceChain(member.userId);
  invariant(chain, label);
  expect(chain).toMatchObject(expected);
  expect(chain.byteLength).toBe(await storedChainBytes(member.userId));
  return chain;
}

test("measures an identity's device chain as devices are added and removed", async () => {
  const genesis = await expectDeviceChain("expected a genesis chain", {
    activeDeviceCount: 1,
    keyEpoch: 1,
    length: 1,
    removedDeviceCount: 0,
  });

  await commitDeviceChange(member, {
    add: generateUserDeviceKeys(),
    signedAt: "2026-12-11T00:00:00.000Z",
  });
  const added = await expectDeviceChain("expected a chain after the add", {
    activeDeviceCount: 2,
    keyEpoch: 1,
    length: 2,
    removedDeviceCount: 0,
  });
  expect(added.byteLength).toBeGreaterThan(genesis.byteLength);
  expect(Date.parse(added.headStoredAt)).toBeGreaterThanOrEqual(
    Date.parse(genesis.headStoredAt),
  );

  await commitDeviceChange(member, {
    removeDeviceId: member.device.deviceId,
    signedAt: "2026-12-11T01:00:00.000Z",
  });
  await expectDeviceChain("expected a chain after the removal", {
    activeDeviceCount: 1,
    keyEpoch: 2,
    length: 3,
    removedDeviceCount: 1,
  });
});

test("reports no device chain for an identity that stores no state", async () => {
  const keys = createTestUser();
  const fingerprint = await toFingerprint(keys.signing.signingPublicKey);
  const [row] = await db
    .insert(users)
    .values({
      defaultOrganizationId: crypto.randomUUID(),
      encapsulationKeyFingerprint: fingerprint,
      encapsulationPublicKey: "unused",
      fingerprint,
      signingPublicKey: "unused",
    })
    .returning({ id: users.id });
  invariant(row, "expected an inserted identity");

  expect(await fetchDeviceChain(row.id)).toBeNull();
});
