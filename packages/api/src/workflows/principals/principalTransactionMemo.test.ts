import { expect, test } from "bun:test";
import {
  type DatabaseTransaction,
  db,
  withDatabaseStatementCounter,
} from "@tearleads/api-shared/postgres";
import { organizations, principalStates } from "@tearleads/api-shared/schema";
import {
  computePrincipalStateHash,
  generateKemSeedAndKeyPair,
  generateSigningSeedAndKeyPair,
  toFingerprint,
} from "@tearleads/crypto";
import { bytesToBase64 } from "@tearleads/encoding";
import { and, eq } from "drizzle-orm";
import invariant from "invariant";
import { seedGenesisUserDeviceState } from "../../../test/helpers/auth/userDeviceStateFixtures";
import { registerOrganization } from "../../../test/helpers/organizationPurge";
import { createPrincipalMemberEnvelopes } from "../../../test/helpers/principals/principalMemberEnvelopes";
import {
  createPrincipalStateSigner,
  signPrincipalState,
} from "../../../test/helpers/principals/principalStateStoreFixtures";
import {
  getCurrentPrincipalState,
  getCurrentPrincipalStatesFor,
  memoizedTransactionPrincipalPolicies,
  principalCurrentStateKey,
} from "../../access/read/principalStateStore";
import { replaceCurrentPrincipalMemberEnvelopesInTransaction } from "../../access/write/principalMemberEnvelopes";
import {
  forgetPrincipalTransactionMemo,
  storeVerifiedPrincipalStateInTransaction,
} from "../../access/write/principalStateStore";
import {
  loadGroupOrganizationDescriptor,
  loadOrganizationDescriptor,
} from "../organizations/organizationDescriptors";
import { lockPrincipalMutationInTransaction } from "./principalMutationLock";
import { loadPrincipalPoliciesForReferences } from "./reads/principalPolicyProjection";

async function organizationFixture() {
  const organizationId = await registerOrganization();
  const [organization] = await db
    .select({ memberGroupId: organizations.memberGroupId })
    .from(organizations)
    .where(eq(organizations.id, organizationId));
  invariant(organization, "expected organization");
  return { memberGroupId: organization.memberGroupId, organizationId };
}

async function statementsOf(work: () => Promise<unknown>): Promise<number> {
  const counter = { statements: 0 };
  await withDatabaseStatementCounter(counter, work);
  return counter.statements;
}

function readOrganizationState(tx: DatabaseTransaction, id: string) {
  return getCurrentPrincipalState("organization", id, tx);
}

/** Run `work`, then roll its transaction back so the fixture is untouched. */
async function inRolledBackTransaction(
  work: (tx: DatabaseTransaction) => Promise<void>,
): Promise<void> {
  const rollback = new Error("rollback");
  await expect(
    db.transaction(async (tx) => {
      await work(tx);
      throw rollback;
    }),
  ).rejects.toBe(rollback);
}

test("a current-state read before the principal lock is never kept", async () => {
  const { organizationId } = await organizationFixture();
  await inRolledBackTransaction(async (tx) => {
    await readOrganizationState(tx, organizationId);
    expect(
      await statementsOf(() => readOrganizationState(tx, organizationId)),
    ).toBe(1);
    await lockPrincipalMutationInTransaction(
      tx,
      "organization",
      organizationId,
    );
    const locked = await readOrganizationState(tx, organizationId);
    expect(
      await statementsOf(async () =>
        expect(await readOrganizationState(tx, organizationId)).toEqual(locked),
      ),
    ).toBe(0);
  });
});

test("a set read answers locked principals from the memo and reads only the rest", async () => {
  const { memberGroupId, organizationId } = await organizationFixture();
  const organization = {
    principalId: organizationId,
    principalType: "organization",
  } as const;
  const member = {
    principalId: memberGroupId,
    principalType: "group",
  } as const;
  const missing = {
    principalId: crypto.randomUUID(),
    principalType: "group",
  } as const;
  await inRolledBackTransaction(async (tx) => {
    const unlocked = await getCurrentPrincipalStatesFor(
      [organization, member],
      tx,
    );
    await lockPrincipalMutationInTransaction(
      tx,
      "organization",
      organizationId,
    );
    await lockPrincipalMutationInTransaction(tx, "group", missing.principalId);
    // The organization is locked but not yet read: one statement reads all
    // three, and keeps the two locked answers (a missing head included).
    expect(
      await statementsOf(async () =>
        expect(
          await getCurrentPrincipalStatesFor(
            [member, organization, missing],
            tx,
          ),
        ).toEqual(unlocked),
      ),
    ).toBe(1);
    // The unlocked group is still read; the locked principals are not.
    expect(
      await statementsOf(async () =>
        expect(
          await getCurrentPrincipalStatesFor(
            [organization, member, missing],
            tx,
          ),
        ).toEqual(unlocked),
      ),
    ).toBe(1);
    expect(
      await statementsOf(async () => {
        const kept = await getCurrentPrincipalStatesFor(
          [organization, missing],
          tx,
        );
        expect([...kept.keys()]).toEqual([
          principalCurrentStateKey(organization),
        ]);
        expect(await readOrganizationState(tx, organizationId)).toEqual(
          kept.get(principalCurrentStateKey(organization)) ?? null,
        );
        expect(
          await getCurrentPrincipalState("group", missing.principalId, tx),
        ).toBeNull();
      }),
    ).toBe(0);
    // A kept head is a copy.
    const first = (await getCurrentPrincipalStatesFor([organization], tx)).get(
      principalCurrentStateKey(organization),
    );
    invariant(first, "expected organization state");
    first.stateHash = "mutated by a caller";
    expect(
      (await getCurrentPrincipalStatesFor([organization], tx)).get(
        principalCurrentStateKey(organization),
      )?.stateHash,
    ).not.toBe("mutated by a caller");
  });
});

test("the root executor never keeps a current state", async () => {
  const { organizationId } = await organizationFixture();
  await db.transaction((tx) =>
    lockPrincipalMutationInTransaction(tx, "organization", organizationId),
  );
  expect(
    await statementsOf(() =>
      getCurrentPrincipalState("organization", organizationId, db),
    ),
  ).toBe(1);
});

test("a kept state is a copy and a delete in the transaction forgets it", async () => {
  const { organizationId } = await organizationFixture();
  await inRolledBackTransaction(async (tx) => {
    await lockPrincipalMutationInTransaction(
      tx,
      "organization",
      organizationId,
    );
    const first = await readOrganizationState(tx, organizationId);
    invariant(first, "expected organization state");
    first.stateHash = "mutated by a caller";
    const second = await readOrganizationState(tx, organizationId);
    expect(second?.stateHash).not.toBe("mutated by a caller");

    forgetPrincipalTransactionMemo(tx);
    await tx
      .delete(principalStates)
      .where(
        and(
          eq(principalStates.principalType, "organization"),
          eq(principalStates.principalId, organizationId),
        ),
      );
    expect(await readOrganizationState(tx, organizationId)).toBeNull();
  });
});

test("a state inserted under the lock is kept as current and other principals stay kept", async () => {
  const { organizationId } = await organizationFixture();
  const { publicKey, secretKey } = generateKemSeedAndKeyPair();
  const { signingPrivateKey, signingPublicKey } =
    generateSigningSeedAndKeyPair();
  const signer = await createPrincipalStateSigner(signingPublicKey);
  await seedGenesisUserDeviceState({
    encapsulationPublicKey: publicKey,
    signingPrivateKey,
    signingPublicKey,
    userId: signer.signerUserId,
  });
  const projection = [{ userId: signer.signerUserId, role: "admin" as const }];
  const envelopes = await createPrincipalMemberEnvelopes({
    principalSecretKey: secretKey,
    projection,
  });
  const groupId = crypto.randomUUID();
  const signGroupState = async (
    version: number,
    prevStateHash: string | null,
  ) =>
    signPrincipalState(
      {
        principalType: "group",
        principalId: groupId,
        version,
        prevStateHash,
        keyEpoch: 1,
        encapsulationPublicKey: bytesToBase64(publicKey),
        keyFingerprint: await toFingerprint(publicKey),
        members: envelopes.stateMembers,
        memberEnvelopes: envelopes.memberEnvelopes,
        projection,
        signedAt: new Date(Date.UTC(2026, 3, 7, 12, version)).toISOString(),
        ...signer,
      },
      signingPrivateKey,
    );
  // Signing reads registered identities on the root executor, so both
  // versions are signed before the transaction opens.
  const initial = await signGroupState(1, null);
  const successor = await signGroupState(
    2,
    await computePrincipalStateHash(initial.state),
  );
  const readGroupState = (tx: DatabaseTransaction) =>
    getCurrentPrincipalState("group", groupId, tx);
  await inRolledBackTransaction(async (tx) => {
    await lockPrincipalMutationInTransaction(
      tx,
      "organization",
      organizationId,
    );
    await lockPrincipalMutationInTransaction(tx, "group", groupId);
    const organization = await readOrganizationState(tx, organizationId);
    invariant(organization, "expected organization state");
    expect(await readGroupState(tx)).toBeNull();
    const first = await storeVerifiedPrincipalStateInTransaction(initial, tx);
    await replaceCurrentPrincipalMemberEnvelopesInTransaction(
      {
        principalType: "group",
        principalId: groupId,
        stateHash: first.state.stateHash,
        envelopes: envelopes.memberEnvelopes,
      },
      tx,
    );
    await loadPrincipalPoliciesForReferences(tx, [first.state, organization]);
    expect(memoizedTransactionPrincipalPolicies(tx)).toHaveLength(2);
    // The first version is the group's current state, and the insert left
    // the organization's kept state alone.
    expect(
      await statementsOf(async () => {
        expect(await readGroupState(tx)).toEqual(first.state);
        expect(await readOrganizationState(tx, organizationId)).toEqual(
          organization,
        );
      }),
    ).toBe(0);

    const second = await storeVerifiedPrincipalStateInTransaction(
      successor,
      tx,
    );
    // Inserting v2 evicts the group's v1 policy while keeping the organization's.
    expect(
      memoizedTransactionPrincipalPolicies(tx).map((p) => p.principalType),
    ).toEqual(["organization"]);
    expect(second.state.version).toBe(2);
    expect(
      await statementsOf(async () =>
        expect(await readGroupState(tx)).toEqual(second.state),
      ),
    ).toBe(0);

    // A replay inserts no row, so the state is read again, and the stored
    // row is the one the insert returned.
    await storeVerifiedPrincipalStateInTransaction(successor, tx);
    expect(
      await statementsOf(async () =>
        expect(await readGroupState(tx)).toEqual(second.state),
      ),
    ).toBe(1);
  });
});

test("organization descriptors are kept only under the organization lock", async () => {
  const { memberGroupId, organizationId } = await organizationFixture();
  await inRolledBackTransaction(async (tx) => {
    // The group's own lock does not cover its organization row.
    await lockPrincipalMutationInTransaction(tx, "group", memberGroupId);
    await loadGroupOrganizationDescriptor(tx, memberGroupId);
    expect(
      await statementsOf(() =>
        loadGroupOrganizationDescriptor(tx, memberGroupId),
      ),
    ).toBe(1);
    await lockPrincipalMutationInTransaction(
      tx,
      "organization",
      organizationId,
    );
    const descriptor = await loadGroupOrganizationDescriptor(tx, memberGroupId);
    expect(descriptor).toMatchObject({ memberGroupId, organizationId });
    expect(
      await statementsOf(async () => {
        expect(
          await loadGroupOrganizationDescriptor(tx, memberGroupId),
        ).toEqual(descriptor);
        expect(await loadOrganizationDescriptor(tx, organizationId)).toEqual(
          descriptor,
        );
      }),
    ).toBe(0);
    forgetPrincipalTransactionMemo(tx);
    expect(
      await statementsOf(() =>
        loadGroupOrganizationDescriptor(tx, memberGroupId),
      ),
    ).toBe(1);
  });
});
