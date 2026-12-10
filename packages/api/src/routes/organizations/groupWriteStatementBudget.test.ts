import { expect, test } from "bun:test";
import {
  db,
  getDefaultApiDatabaseKind,
  withDatabaseStatementCounter,
} from "@tearleads/api-shared/postgres";
import { generateKemSeedAndKeyPair, toFingerprint } from "@tearleads/crypto";
import { bytesToBase64 } from "@tearleads/encoding";
import { createTestUser, type TestUser } from "@tearleads/test-utils";
import invariant from "invariant";
import { authenticate } from "../../../test/helpers/authenticate";
import { createGroupRequest } from "../../../test/helpers/organizationGroup";
import { createPrincipalMemberEnvelopes } from "../../../test/helpers/principalMemberEnvelopes";
import {
  buildOrganizationGroupPolicyCommitRequest,
  getDefaultOrganizationId,
  submitOrganizationGroupPolicyCommit,
} from "../../../test/helpers/principalPolicy";
import { signPrincipalStateBundle } from "../../../test/helpers/principalState";
import { registerUser } from "../../../test/helpers/registerUser";
import {
  getCurrentPrincipalState,
  getPrincipalStatePayloadForState,
  listCurrentPrincipalProjectionMembers,
} from "../../access/read/principalStateStore";
import { routeApp } from "../../routeApp";

async function countStatements(run: () => Promise<Response>) {
  const counter = { statements: 0 };
  const response = await withDatabaseStatementCounter(counter, run);
  expect(response.status).toBe(200);
  return counter.statements;
}

function postGroup(actor: TestUser, organizationId: string, body: unknown) {
  return routeApp.request(`/organizations/${organizationId}/groups`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${actor.token}`,
    },
    body: JSON.stringify(body),
  });
}

/** The group's successor: same members and name, rotated principal key. */
async function signGroupSuccessor(actor: TestUser, groupId: string) {
  const current = await getCurrentPrincipalState("group", groupId, db);
  invariant(current, "expected the group policy");
  const payload = await getPrincipalStatePayloadForState(
    "group",
    groupId,
    current.stateHash,
    db,
  );
  invariant(payload, "expected the group payload");
  const projection = (
    await listCurrentPrincipalProjectionMembers("group", groupId, db)
  ).map(({ role, userId, identityBundleFingerprint }) => ({
    role,
    userId,
    identityBundleFingerprint,
  }));
  const principalKem = generateKemSeedAndKeyPair();
  const { memberEnvelopes, stateMembers } =
    await createPrincipalMemberEnvelopes({
      principalSecretKey: principalKem.secretKey,
      projection,
    });
  const signed = await signPrincipalStateBundle({
    principalType: "group",
    principalId: groupId,
    version: current.version + 1,
    prevStateHash: current.stateHash,
    keyEpoch: current.keyEpoch + 1,
    encapsulationPublicKey: bytesToBase64(principalKem.publicKey),
    keyFingerprint: await toFingerprint(principalKem.publicKey),
    members: stateMembers,
    projection,
    grants: [],
    externalAuthority: null,
    payloadCiphertext: payload.ciphertext,
    signedAt: new Date("2026-05-13T12:00:00.000Z").toISOString(),
    signerUserId: actor.userId,
    signerUserKeyFingerprint: actor.fingerprint,
    signingPrivateKey: actor.signing.signingPrivateKey,
    memberEnvelopes,
  });
  return {
    state: signed.state,
    encryptedPayload: signed.encryptedPayload,
    projection: signed.projection,
    grants: signed.grants,
    memberEnvelopes: signed.memberEnvelopes,
  };
}

// Bounds are the Postgres counts, which include the two transaction-control
// statements PGlite hides. Before per-transaction memos of current principal
// states and organization descriptors under their locks: create 132 (PGlite
// and SQLite) / 134 (Postgres), commit 155 / 159. After: 117 / 119 and
// 133 / 137. Once policy writes acknowledged heads instead of re-reading the
// stored bundle: 114 / 116 and 127 / 131. Batched history and verified
// projection handoffs plus the two identity-registry verification reads now
// measure 89 and 109 on PGlite. Skipping the held read-model head relock,
// reusing roster sync's Members reachability for seats and publishing the
// history progress rows in one upsert: 86 and 105. PGlite now measures 82
// and 101, and Postgres two / four transaction controls more; admission reads
// remain at every original guard. Counting the route alone, a commit whose
// organization directory keeps its key measures the same as one that rotates
// it (92 on PGlite, 94 on Postgres), and sends the same bytes.
test("group create and group policy commit stay within their statement budgets", async () => {
  const actor = createTestUser();
  await registerUser(actor);
  await authenticate(actor);
  const organizationId = await getDefaultOrganizationId(actor.userId);
  const groupId = crypto.randomUUID();
  const createBody = await createGroupRequest({
    actor,
    groupId,
    name: "Operators",
  });

  const create = await countStatements(async () =>
    postGroup(actor, organizationId, createBody),
  );
  const groupPolicy = await signGroupSuccessor(actor, groupId);
  const commit = await countStatements(() =>
    submitOrganizationGroupPolicyCommit({
      actor,
      groupId,
      groupPolicy,
      organizationId,
      request: (path, init) => routeApp.request(path, init),
    }),
  );

  // Route execution alone, each request built first: a commit whose
  // organization directory keeps its key against one that rotates it.
  const routeStatements = async (keepKeyWith?: Uint8Array) => {
    const body = await buildOrganizationGroupPolicyCommitRequest({
      actor,
      groupPolicy: await signGroupSuccessor(actor, groupId),
      keepKeyWith,
      organizationId,
    });
    return countStatements(async () =>
      routeApp.request(
        `/organizations/${organizationId}/groups/${groupId}/policy-commit`,
        {
          method: "PUT",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${actor.token}`,
          },
          body: JSON.stringify(body),
        },
      ),
    );
  };
  const rotatedRoute = await routeStatements();
  const keptRoute = await routeStatements(actor.userEncryptionKem.secretKey);

  expect(create).toBeLessThanOrEqual(
    82 + (getDefaultApiDatabaseKind() === "postgres" ? 2 : 0),
  );
  expect(commit).toBeLessThanOrEqual(
    101 + (getDefaultApiDatabaseKind() === "postgres" ? 4 : 0),
  );
  for (const statements of [rotatedRoute, keptRoute])
    expect(statements).toBeLessThanOrEqual(
      92 + (getDefaultApiDatabaseKind() === "postgres" ? 2 : 0),
    );
  expect(keptRoute).toBeLessThanOrEqual(rotatedRoute);
});

// An Admins-governed create cites the current Admins head as its external
// authority. Registration publishes that head's strict Admins progress beside
// its policy progress, so the first such create commits without a 202
// preparation round (which re-ran the whole transaction: 142 statements).
test("the first Admins-governed group create stays within its statement budget", async () => {
  const actor = createTestUser();
  await registerUser(actor);
  await authenticate(actor);
  const organizationId = await getDefaultOrganizationId(actor.userId);
  const groupId = crypto.randomUUID();
  const createBody = await createGroupRequest({
    actor,
    groupId,
    includeActorAsAdmin: false,
    name: "Governed",
  });

  const create = await countStatements(async () =>
    postGroup(actor, organizationId, createBody),
  );

  // Measured 87 on PGlite and 89 on Postgres.
  expect(create).toBeLessThanOrEqual(
    87 + (getDefaultApiDatabaseKind() === "postgres" ? 2 : 0),
  );
});
