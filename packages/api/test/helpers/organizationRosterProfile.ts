import { db } from "@tearleads/api-shared/postgres";
import {
  containers,
  organizationRosterEntries,
} from "@tearleads/api-shared/schema";
import { deriveOrganizationRosterProfileContainerSystemSlot } from "@tearleads/crypto";
import { createTestUser, type TestUser } from "@tearleads/test-utils";
import { and, eq } from "drizzle-orm";
import { routeApp } from "../../src/routeApp";
import { addMemberGroupUser } from "./organizationMember";
import { registerAndAuthenticateWithOrganization } from "./registerUser";

/** A direct write that changes no row would leave its test proving nothing. */
function expectOneRow(write: string, changed: number): void {
  if (changed !== 1) {
    throw new Error(`Expected the ${write} to change one row, not ${changed}`);
  }
}

interface RosterEntryKey {
  readonly organizationId: string;
  readonly userId: string;
}

/** An organization's creator, its admin, and a second user added to Members. */
export async function createOrganizationWithMember() {
  const actor = createTestUser();
  const organizationId = await registerAndAuthenticateWithOrganization(actor);
  const member = createTestUser();
  await registerAndAuthenticateWithOrganization(member);
  await addMemberGroupUser({
    actor,
    memberUserId: member.userId,
    organizationId,
  });
  return { actor, member, organizationId };
}

/** Inserts the organization's roster profile container under the actor's root. */
export async function insertRosterProfileContainer(input: {
  readonly actor: TestUser;
  readonly organizationId: string;
}): Promise<string> {
  const containerId = crypto.randomUUID();
  await db.insert(containers).values({
    depth: 1,
    id: containerId,
    organizationId: input.organizationId,
    parentId: input.actor.rootContainerId,
    systemSlot: await deriveOrganizationRosterProfileContainerSystemSlot({
      organizationId: input.organizationId,
    }),
  });
  return containerId;
}

/** Relabels an existing container as the organization's roster profile container. */
export async function stampRosterProfileContainer(input: {
  readonly containerId: string;
  readonly organizationId: string;
}): Promise<void> {
  const stamped = await db
    .update(containers)
    .set({
      systemSlot: await deriveOrganizationRosterProfileContainerSystemSlot({
        organizationId: input.organizationId,
      }),
    })
    .where(eq(containers.id, input.containerId))
    .returning({ id: containers.id });
  expectOneRow("container stamp", stamped.length);
}

/** Sends the roster PUT that binds `profileDocumentId` to the user's entry. */
export async function putRosterProfile(
  input: RosterEntryKey & {
    readonly profileDocumentId: string | null;
    readonly token: string;
  },
): Promise<Response> {
  return routeApp.request(
    `/organizations/${input.organizationId}/roster/${input.userId}`,
    {
      method: "PUT",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${input.token}`,
      },
      body: JSON.stringify({ profileDocumentId: input.profileDocumentId }),
    },
  );
}

/** The stored roster pointer, or undefined when the user has no entry. */
export async function loadRosterProfileDocumentId(
  input: RosterEntryKey,
): Promise<string | null | undefined> {
  const [entry] = await db
    .select({ profileDocumentId: organizationRosterEntries.profileDocumentId })
    .from(organizationRosterEntries)
    .where(
      and(
        eq(organizationRosterEntries.organizationId, input.organizationId),
        eq(organizationRosterEntries.userId, input.userId),
      ),
    );
  return entry?.profileDocumentId;
}

/** Writes a roster pointer directly, bypassing the route's validation. */
export async function storeRosterProfileDocumentId(
  input: RosterEntryKey & { readonly profileDocumentId: string },
): Promise<void> {
  const stored = await db
    .update(organizationRosterEntries)
    .set({ profileDocumentId: input.profileDocumentId })
    .where(
      and(
        eq(organizationRosterEntries.organizationId, input.organizationId),
        eq(organizationRosterEntries.userId, input.userId),
      ),
    )
    .returning({ userId: organizationRosterEntries.userId });
  expectOneRow("roster pointer write", stored.length);
}
