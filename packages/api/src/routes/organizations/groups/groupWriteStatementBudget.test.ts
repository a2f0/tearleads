import { expect, test } from "bun:test";
import {
  db,
  getDefaultApiDatabaseKind,
  withDatabaseStatementCounter,
} from "@tearleads/api-shared/postgres";
import { createTestUser, type TestUser } from "@tearleads/test-utils";
import invariant from "invariant";
import { postOrganizationGroup } from "../../../../test/helpers/organizations/groupRouteFixtures";
import { createGroupRequest } from "../../../../test/helpers/organizations/organizationGroup";
import { submitPolicyCommitRequest } from "../../../../test/helpers/principals/compoundPolicyFixtures";
import { signPolicySuccessorBundle } from "../../../../test/helpers/principals/policyFixtures";
import {
  buildOrganizationGroupPolicyCommitRequest,
  submitOrganizationGroupPolicyCommit,
  toPolicyRequest,
} from "../../../../test/helpers/principals/principalPolicy";
import { registerAndAuthenticateWithOrganization } from "../../../../test/helpers/registerUser";
import {
  getCurrentPrincipalState,
  getPrincipalStatePayloadForState,
  listCurrentPrincipalProjectionMembers,
} from "../../../access/read/principalStateStore";
import { routeApp } from "../../../routeApp";

async function countStatements(run: () => Promise<Response> | Response) {
  const counter = { statements: 0 };
  const response = await withDatabaseStatementCounter(counter, async () =>
    run(),
  );
  expect(response.status).toBe(200);
  return counter.statements;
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
  const signed = await signPolicySuccessorBundle({
    actor,
    currentState: current,
    payloadCiphertext: payload.ciphertext,
    principalId: groupId,
    principalType: "group",
    projection,
    signedAt: "2026-05-13T12:00:00.000Z",
  });
  return toPolicyRequest(signed);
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
  const organizationId = await registerAndAuthenticateWithOrganization(actor);
  const groupId = crypto.randomUUID();
  const createBody = await createGroupRequest({
    actor,
    groupId,
    name: "Operators",
  });

  const create = await countStatements(() =>
    postOrganizationGroup({
      actor,
      body: createBody,
      organizationId,
      raw: true,
    }),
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
    return countStatements(() =>
      submitPolicyCommitRequest({
        body,
        groupId,
        organizationId,
        token: actor.token,
      }),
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
  const organizationId = await registerAndAuthenticateWithOrganization(actor);
  const groupId = crypto.randomUUID();
  const createBody = await createGroupRequest({
    actor,
    groupId,
    includeActorAsAdmin: false,
    name: "Governed",
  });

  const create = await countStatements(() =>
    postOrganizationGroup({
      actor,
      body: createBody,
      organizationId,
      raw: true,
    }),
  );

  // Measured 87 on PGlite and 89 on Postgres.
  expect(create).toBeLessThanOrEqual(
    87 + (getDefaultApiDatabaseKind() === "postgres" ? 2 : 0),
  );
});
