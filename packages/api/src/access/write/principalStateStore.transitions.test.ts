import { expect, test } from "bun:test";
import {
  db,
  withDatabaseStatementCounter,
} from "@tearleads/api-shared/postgres";
import { generateKemSeedAndKeyPair, toFingerprint } from "@tearleads/crypto";
import {
  buildSignedPrincipalState,
  createSignedPrincipalSigner,
  storeSignedPrincipalState,
} from "../../../test/helpers/accessWrite/principalStateFixtures";
import { storePrincipalState as storeVerifiedPrincipalState } from "../../../test/helpers/principalState";
import { getCurrentPrincipalState } from "../read/principalStateStore";

async function createExternalAuthorityFixture(publicKey: Uint8Array) {
  return {
    principalType: "group" as const,
    principalId: crypto.randomUUID(),
    version: 1,
    keyEpoch: 1,
    stateHash: crypto.randomUUID(),
    keyFingerprint: await toFingerprint(publicKey),
  };
}

test("storeVerifiedPrincipalState accepts empty initial states signed by authorized external admins", async () => {
  const { publicKey } = generateKemSeedAndKeyPair();
  const signer = await createSignedPrincipalSigner();
  const externalAuthority = await createExternalAuthorityFixture(publicKey);
  const signedState = await buildSignedPrincipalState({
    principalType: "group",
    kemPublicKey: publicKey,
    members: [],
    projection: [],
    externalAuthority,
    signedAt: "2026-04-07T12:08:00.000Z",
    signer,
    signingPrivateKey: signer.signingPrivateKey,
  });
  await expect(storeVerifiedPrincipalState(signedState, db)).rejects.toThrow(
    "Principal state signer must be an admin",
  );
  const storedState = await storeVerifiedPrincipalState(signedState, db, {
    authorizeExternalAdminSigner: async ({ signerUserId }) =>
      signerUserId === signer.signerUserId,
  });
  expect(storedState.memberCount).toBe(0);
});

test("storeVerifiedPrincipalState keeps external authority off direct and member-bearing initial states", async () => {
  const { publicKey } = generateKemSeedAndKeyPair();
  const signer = await createSignedPrincipalSigner();
  const externalAuthority = await createExternalAuthorityFixture(publicKey);
  const initialState = (adminUserId: string) =>
    buildSignedPrincipalState({
      principalType: "group",
      kemPublicKey: publicKey,
      members: [{ userId: adminUserId }],
      projection: [{ userId: adminUserId, role: "admin" }],
      externalAuthority,
      signedAt: "2026-04-07T12:08:00.000Z",
      signer,
      signingPrivateKey: signer.signingPrivateKey,
    });
  let authorizerCalls = 0;
  const options = {
    authorizeExternalAdminSigner: async () => {
      authorizerCalls += 1;
      return true;
    },
  };

  await expect(
    storeVerifiedPrincipalState(
      await initialState(signer.signerUserId),
      db,
      options,
    ),
  ).rejects.toThrow(
    "Directly authorized principal state cannot cite external authority",
  );
  await expect(
    storeVerifiedPrincipalState(
      await initialState((await createSignedPrincipalSigner()).signerUserId),
      db,
      options,
    ),
  ).rejects.toThrow("Principal state signer must be an admin");
  expect(authorizerCalls).toBe(0);
});

test("storeVerifiedPrincipalState rejects successor states signed by non-admins", async () => {
  const principalKeyPair = generateKemSeedAndKeyPair();
  const adminSigner = await createSignedPrincipalSigner();
  const outsiderSigner = await createSignedPrincipalSigner();
  const principalId = crypto.randomUUID();
  const storedInitialState = await storeSignedPrincipalState({
    principalType: "group",
    principalId,
    kemPublicKey: principalKeyPair.publicKey,
    signedAt: new Date("2026-04-07T12:08:00.000Z").toISOString(),
    signer: adminSigner,
    signingPrivateKey: adminSigner.signingPrivateKey,
  });
  const successorState = await buildSignedPrincipalState({
    principalType: "group",
    principalId,
    version: 2,
    prevStateHash: storedInitialState.stateHash,
    kemPublicKey: principalKeyPair.publicKey,
    signedAt: new Date("2026-04-07T12:09:00.000Z").toISOString(),
    signer: outsiderSigner,
    signingPrivateKey: outsiderSigner.signingPrivateKey,
  });

  await expect(storeVerifiedPrincipalState(successorState, db)).rejects.toThrow(
    "Principal state signer must be an admin",
  );
});

test("storeVerifiedPrincipalState rejects member removal without key rotation", async () => {
  const signer = await createSignedPrincipalSigner();
  const { publicKey } = generateKemSeedAndKeyPair();
  const principalId = crypto.randomUUID();
  const removedUserId = (await createSignedPrincipalSigner()).signerUserId;
  const initialState = await storeSignedPrincipalState({
    principalType: "group",
    principalId,
    kemPublicKey: publicKey,
    members: [{ userId: signer.signerUserId }, { userId: removedUserId }],
    projection: [
      { userId: signer.signerUserId, role: "admin" },
      { userId: removedUserId, role: "member" },
    ],
    signedAt: new Date("2026-04-07T12:12:00.000Z").toISOString(),
    signer,
    signingPrivateKey: signer.signingPrivateKey,
  });

  await expect(
    storeSignedPrincipalState({
      principalType: "group",
      principalId,
      version: 2,
      prevStateHash: initialState.stateHash,
      kemPublicKey: publicKey,
      signedAt: new Date("2026-04-07T12:13:00.000Z").toISOString(),
      signer,
      signingPrivateKey: signer.signingPrivateKey,
    }),
  ).rejects.toThrow(
    "Principal policy shrink requires a new key epoch and key material",
  );
});

// No epoch-key table backs this: the transition rule on the linear version
// chain alone keeps one key per epoch.
test("storeVerifiedPrincipalState refuses a same-epoch key swap", async () => {
  const signer = await createSignedPrincipalSigner();
  const principalId = crypto.randomUUID();
  const kemA = generateKemSeedAndKeyPair();
  const kemB = generateKemSeedAndKeyPair();
  const signVersion = (input: {
    readonly keyEpoch: number;
    readonly kemPublicKey: Uint8Array;
    readonly prevStateHash: string | null;
    readonly version: number;
  }) =>
    buildSignedPrincipalState({
      principalType: "group",
      principalId,
      version: input.version,
      prevStateHash: input.prevStateHash,
      keyEpoch: input.keyEpoch,
      kemPublicKey: input.kemPublicKey,
      signedAt: new Date(Date.UTC(2026, 3, 7, 14, input.version)).toISOString(),
      signer,
      signingPrivateKey: signer.signingPrivateKey,
    });

  const first = await storeVerifiedPrincipalState(
    await signVersion({
      keyEpoch: 1,
      kemPublicKey: kemA.publicKey,
      prevStateHash: null,
      version: 1,
    }),
    db,
  );
  await expect(
    storeVerifiedPrincipalState(
      await signVersion({
        keyEpoch: 1,
        kemPublicKey: kemB.publicKey,
        prevStateHash: first.stateHash,
        version: 2,
      }),
      db,
    ),
  ).rejects.toThrow("Principal policy key change requires a new key epoch");

  const rotationBundle = await signVersion({
    keyEpoch: 2,
    kemPublicKey: kemB.publicKey,
    prevStateHash: first.stateHash,
    version: 2,
  });
  const counter = { statements: 0 };
  const rotated = await withDatabaseStatementCounter(counter, () =>
    storeVerifiedPrincipalState(rotationBundle, db),
  );
  // PGlite / SQLite / Postgres: 9 / 11 / 11 while each store also inserted
  // its epoch-key copy; 8 / 10 / 10 after.
  expect(counter.statements).toBeLessThanOrEqual(10);
  // Swapping back to the first key inside epoch 2 is the same refusal.
  await expect(
    storeVerifiedPrincipalState(
      await signVersion({
        keyEpoch: 2,
        kemPublicKey: kemA.publicKey,
        prevStateHash: rotated.stateHash,
        version: 3,
      }),
      db,
    ),
  ).rejects.toThrow("Principal policy key change requires a new key epoch");

  const current = await getCurrentPrincipalState("group", principalId, db);
  expect(current?.version).toBe(2);
  expect(current?.keyEpoch).toBe(2);
  expect(current?.keyFingerprint).toBe(await toFingerprint(kemB.publicKey));
});
