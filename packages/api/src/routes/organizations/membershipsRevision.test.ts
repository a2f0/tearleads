import { expect, test } from "bun:test";
import {
  db,
  withDatabaseStatementCounter,
} from "@tearleads/api-shared/postgres";
import { organizationRosterEntries } from "@tearleads/api-shared/schema";
import { createTestUser, type TestUser } from "@tearleads/test-utils";
import { isOrganizationMembershipsResponse } from "@tearleads/validators/response";
import { and, eq } from "drizzle-orm";
import { authenticate } from "../../../test/helpers/authenticate";
import { registerUser } from "../../../test/helpers/registerUser";
import { createRouteApp } from "../../routeApp";
import { readOrganizationMembershipsRevision } from "../../services/organizations/memberships";

const app = createRouteApp({ publish: async () => undefined });

async function registeredUser(): Promise<TestUser> {
  const user = createTestUser();
  await registerUser(user);
  await authenticate(user);
  return user;
}

async function listedRevision(user: TestUser): Promise<string> {
  const response = await app.request("/organization-memberships", {
    headers: { Authorization: `Bearer ${user.token}` },
  });
  expect(response.status).toBe(200);
  const body: unknown = await response.json();
  if (!isOrganizationMembershipsResponse(body) || !body.revision) {
    throw new Error("Expected a memberships response with a revision");
  }
  return body.revision;
}

async function setSyncPaused(
  user: TestUser,
  organizationId: string,
  syncPaused: boolean,
): Promise<void> {
  const response = await app.request(
    `/organization-memberships/${organizationId}`,
    {
      body: JSON.stringify({ syncPaused }),
      headers: {
        Authorization: `Bearer ${user.token}`,
        "Content-Type": "application/json",
      },
      method: "PUT",
    },
  );
  expect(response.status).toBe(200);
}

async function enroll(user: TestUser): Promise<string> {
  const organizationId = crypto.randomUUID();
  await db.insert(organizationRosterEntries).values({
    organizationId,
    status: "active",
    userId: user.userId,
  });
  return organizationId;
}

test("the list's revision is what the realtime gateway reads, and moves exactly when a row does", async () => {
  const user = await registeredUser();
  const other = await registeredUser();
  const organizationId = await enroll(user);

  const initial = await listedRevision(user);
  expect(initial).toMatch(/^[A-Za-z0-9_-]{43}$/);
  // The same rows read again, by either reader, name the same revision.
  expect(await listedRevision(user)).toBe(initial);
  expect(await readOrganizationMembershipsRevision(db, user.userId)).toBe(
    initial,
  );
  // Another user's rows are another list.
  expect(await listedRevision(other)).not.toBe(initial);

  // Each kind of change to the caller's rows moves it: a choice,
  await setSyncPaused(user, organizationId, true);
  const paused = await listedRevision(user);
  expect(paused).not.toBe(initial);
  expect(await readOrganizationMembershipsRevision(db, user.userId)).toBe(
    paused,
  );

  // a new membership,
  const joinedOrganizationId = await enroll(user);
  const joined = await listedRevision(user);
  expect(joined).not.toBe(paused);

  // and a removal, which publishes no user-scoped hint.
  await db
    .update(organizationRosterEntries)
    .set({ status: "disabled" })
    .where(
      and(
        eq(organizationRosterEntries.organizationId, joinedOrganizationId),
        eq(organizationRosterEntries.userId, user.userId),
      ),
    );
  expect(await listedRevision(user)).toBe(paused);

  // Returning to an earlier list returns to its revision: the token names
  // the rows, not a point in their history.
  await setSyncPaused(user, organizationId, false);
  expect(await listedRevision(user)).toBe(initial);
  expect(await readOrganizationMembershipsRevision(db, user.userId)).toBe(
    initial,
  );
  // Another user's change leaves it alone.
  await enroll(other);
  expect(await listedRevision(user)).toBe(initial);
});

test("reading the revision for an acknowledgement costs the one statement the list route costs", async () => {
  const user = await registeredUser();
  await enroll(user);

  const gateway = { statements: 0 };
  const revision = await withDatabaseStatementCounter(gateway, () =>
    readOrganizationMembershipsRevision(db, user.userId),
  );
  const route = { statements: 0 };
  const listed = await withDatabaseStatementCounter(route, () =>
    listedRevision(user),
  );

  expect(listed).toBe(revision);
  // The acknowledgement's read replaces the request's, statement for
  // statement: the gateway pays one more, the route one less.
  expect(gateway.statements).toBe(1);
  expect(route.statements).toBe(1);
});
