import { expect, test } from "bun:test";
import {
  db,
  withDatabaseStatementCounter,
} from "@tearleads/api-shared/postgres";
import { users } from "@tearleads/api-shared/schema";
import type { SignedPrincipalState } from "@tearleads/crypto";
import { bytesToBase64 } from "@tearleads/encoding";
import { eq, inArray } from "drizzle-orm";
import { traceDocumentCreate } from "../../../test/helpers/documentCreateTouchFixture";
import { loadPrincipalStateSigner } from "../shared/internal/principals/principalStateSigner";
import { insertUserReturningIdentity } from "../write/signerRows";
import { listRegisteredUserIdentityKeys } from "./principalIdentityBundles";
import { loadSignerRow } from "./signerRows";

function identityRow(userId: string) {
  return {
    defaultOrganizationId: crypto.randomUUID(),
    encapsulationKeyFingerprint: `encapsulation-${userId}`,
    encapsulationPublicKey: "AA==",
    fingerprint: `signer-${userId}`,
    id: userId,
    signingPublicKey: "CQo=",
  };
}

async function statementsOf(work: () => Promise<unknown>): Promise<number> {
  const counter = { statements: 0 };
  await withDatabaseStatementCounter(counter, work);
  return counter.statements;
}

test("the principal state signer read joins the transaction's signer memo", async () => {
  const userId = crypto.randomUUID();
  const fingerprint = `signer-${userId}`;
  const signingPublicKey = new Uint8Array([9, 10]);
  await db.insert(users).values({
    defaultOrganizationId: crypto.randomUUID(),
    encapsulationKeyFingerprint: `encapsulation-${userId}`,
    encapsulationPublicKey: "AA==",
    fingerprint,
    id: userId,
    signingPublicKey: bytesToBase64(signingPublicKey),
  });
  const state = {
    principalId: crypto.randomUUID(),
    signerDeviceId: "root",
    signerUserId: userId,
    signerUserKeyFingerprint: fingerprint,
  } as SignedPrincipalState;

  try {
    await db.transaction(async (tx) => {
      const counter = { statements: 0 };
      await withDatabaseStatementCounter(counter, async () => {
        expect((await loadSignerRow(tx, userId))?.fingerprint).toBe(
          fingerprint,
        );
        await expect(loadPrincipalStateSigner(state, tx)).resolves.toEqual({
          kind: "active",
          signingPublicKey,
          userId,
        });
        // The fingerprint check still runs on the memoized row.
        await expect(
          loadPrincipalStateSigner(
            { ...state, signerUserKeyFingerprint: "other" },
            tx,
          ),
        ).rejects.toThrow("Principal state signer fingerprint mismatch");
      });
      expect(counter.statements).toBe(1);
    });
  } finally {
    await db.delete(users).where(eq(users.id, userId));
  }
});

test("a transaction reads each identity row once for its signer and identity readers", async () => {
  const first = crypto.randomUUID();
  const second = crypto.randomUUID();
  const unregistered = crypto.randomUUID();
  await db.insert(users).values([identityRow(first), identityRow(second)]);
  const sorted = <Key extends { userId: string }>(keys: Key[]) =>
    [...keys].sort((left, right) => (left.userId < right.userId ? -1 : 1));

  try {
    const stored = sorted(
      await listRegisteredUserIdentityKeys(db, [first, second, unregistered]),
    );
    expect(stored.map((key) => key.userId)).toEqual([first, second].sort());
    await db.transaction(async (tx) => {
      expect(
        await statementsOf(() => listRegisteredUserIdentityKeys(tx, [first])),
      ).toBe(1);
      // The signer read is served from the identity row already read.
      expect(
        await statementsOf(async () =>
          expect(await loadSignerRow(tx, first)).toEqual({
            fingerprint: `signer-${first}`,
            signingPublicKey: "CQo=",
          }),
        ),
      ).toBe(0);
      // Only the ids not yet read are selected, in one statement.
      let keys: Awaited<ReturnType<typeof listRegisteredUserIdentityKeys>> = [];
      expect(
        await statementsOf(async () => {
          keys = await listRegisteredUserIdentityKeys(tx, [
            first,
            second,
            unregistered,
            second,
          ]);
        }),
      ).toBe(1);
      expect(sorted(keys)).toEqual(stored);
      expect(
        await statementsOf(() =>
          listRegisteredUserIdentityKeys(tx, [second, first]),
        ),
      ).toBe(0);
      // A miss is never kept: the user may register later in the transaction.
      expect(
        await statementsOf(() =>
          listRegisteredUserIdentityKeys(tx, [unregistered, first]),
        ),
      ).toBe(1);
      await tx.insert(users).values(identityRow(unregistered));
      expect(
        (await listRegisteredUserIdentityKeys(tx, [unregistered])).map(
          (key) => key.signingKeyFingerprint,
        ),
      ).toEqual([`signer-${unregistered}`]);
    });

    // The root executor keeps no identity rows.
    expect(
      await statementsOf(async () => {
        await listRegisteredUserIdentityKeys(db, [first]);
        await listRegisteredUserIdentityKeys(db, [first]);
      }),
    ).toBe(2);
  } finally {
    await db
      .delete(users)
      .where(inArray(users.id, [first, second, unregistered]));
  }
});

test("a transaction keeps the identity row its own insert returned", async () => {
  // Submitted in upper case: the stored id, and so the returned one, is not.
  const userId = crypto.randomUUID();
  const submitted = { ...identityRow(userId), id: userId.toUpperCase() };
  const stored = {
    encapsulationKeyFingerprint: submitted.encapsulationKeyFingerprint,
    encapsulationPublicKey: submitted.encapsulationPublicKey,
    fingerprint: submitted.fingerprint,
    signingPublicKey: submitted.signingPublicKey,
    userId,
  };
  const storedKeys = [
    {
      encapsulationKeyFingerprint: stored.encapsulationKeyFingerprint,
      encapsulationPublicKey: stored.encapsulationPublicKey,
      signingKeyFingerprint: stored.fingerprint,
      signingPublicKey: stored.signingPublicKey,
      userId,
    },
  ];
  const other = crypto.randomUUID();

  try {
    await db.transaction(async (tx) => {
      expect(await insertUserReturningIdentity(tx, submitted)).toEqual(stored);
      // What is kept is the returned row, under the stored id: the signer
      // and identity readers of that id send nothing.
      expect(
        await statementsOf(async () => {
          // Only the signer fields, although the whole row is held.
          expect(await loadSignerRow(tx, userId)).toEqual({
            fingerprint: stored.fingerprint,
            signingPublicKey: stored.signingPublicKey,
          });
          expect(await listRegisteredUserIdentityKeys(tx, [userId])).toEqual(
            storedKeys,
          );
        }),
      ).toBe(0);

      // A fingerprint already registered inserts nothing and keeps nothing.
      expect(
        await insertUserReturningIdentity(tx, {
          ...identityRow(other),
          fingerprint: submitted.fingerprint,
        }),
      ).toBeNull();
      expect(
        await statementsOf(async () =>
          expect(await loadSignerRow(tx, other)).toBeUndefined(),
        ),
      ).toBe(1);
    });
    // The kept row is the one a read of the stored row returns.
    expect(await listRegisteredUserIdentityKeys(db, [userId])).toEqual(
      storedKeys,
    );

    // On the root executor the insert keeps nothing.
    expect(
      (await insertUserReturningIdentity(db, identityRow(other)))?.userId,
    ).toBe(other);
    expect(await statementsOf(() => loadSignerRow(db, other))).toBe(1);
  } finally {
    await db.delete(users).where(inArray(users.id, [userId, other]));
  }
});

/** The column list of each `users` select among the traced statements. */
function usersSelects(queries: readonly { readonly sql: string }[]) {
  return queries.flatMap(({ sql }) => {
    const columns = /^select (.*) from "users" /.exec(sql)?.[1];
    return columns === undefined ? [] : [columns];
  });
}

test("a transaction's signer read selects the signer columns until it holds the identity row", async () => {
  const signerOnly = crypto.randomUUID();
  const identityFirst = crypto.randomUUID();
  await db
    .insert(users)
    .values([identityRow(signerOnly), identityRow(identityFirst)]);
  const signerColumns = '"fingerprint", "signing_public_key"';
  const identityColumns =
    '"encapsulation_key_fingerprint", "encapsulation_public_key", "fingerprint", "signing_public_key", "id"';

  try {
    await db.transaction(async (tx) => {
      // The hot read: a signer check pulls neither encapsulation column.
      const signer = await traceDocumentCreate(() =>
        loadSignerRow(tx, signerOnly),
      );
      expect(signer.result).toEqual({
        fingerprint: `signer-${signerOnly}`,
        signingPublicKey: "CQo=",
      });
      expect(usersSelects(signer.queries)).toEqual([signerColumns]);
      expect(
        (await traceDocumentCreate(() => loadSignerRow(tx, signerOnly)))
          .queries,
      ).toEqual([]);

      // A kept signer row is not an identity row: the identity read selects.
      const identity = await traceDocumentCreate(() =>
        listRegisteredUserIdentityKeys(tx, [signerOnly, identityFirst]),
      );
      expect(usersSelects(identity.queries)).toEqual([identityColumns]);
      expect(identity.result.map((key) => key.userId).sort()).toEqual(
        [signerOnly, identityFirst].sort(),
      );

      // An identity row the transaction holds answers a signer read alone.
      const held = await traceDocumentCreate(() =>
        loadSignerRow(tx, identityFirst),
      );
      // The same shape as the two-column read above, not the held row.
      expect(held.result).toEqual({
        fingerprint: `signer-${identityFirst}`,
        signingPublicKey: "CQo=",
      });
      expect(held.queries).toEqual([]);
    });
  } finally {
    await db
      .delete(users)
      .where(inArray(users.id, [signerOnly, identityFirst]));
  }
});
