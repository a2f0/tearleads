import { expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import {
  accessEvents,
  accessManifests,
  principalMembershipProjection,
} from "@tearleads/api-shared/schema";
import {
  readKeyingCanonicalJson,
  verifyContainerDeleteEvent,
  verifySignedAccessEvent,
} from "@tearleads/crypto";
import type { TestUser } from "@tearleads/test-utils";
import {
  decodeContainerWriterProjectionBatch,
  isQueryContainerWriterProjectionsWireResponse,
} from "@tearleads/validators/response";
import { and, eq } from "drizzle-orm";
import invariant from "invariant";
import {
  buildContainerDeleteRequest,
  postContainerDelete,
} from "../../../test/helpers/containers/containerDelete";
import { grantedChild } from "../../../test/helpers/containers/grantedChildContainer";
import { createChildContainer } from "../../../test/helpers/keyingWriterProjectionChild";
import {
  asVerifiedContainerManifest,
  loadPrincipalPoliciesForContainerPath,
} from "../../../test/helpers/keyingWriterProjectionKit";
import { addUserToAdminGroup } from "../../../test/helpers/organizations/organizationAdmin";
import { joinOrg } from "../../../test/helpers/organizations/organizationMembership";
import { registeredUser } from "../../../test/helpers/registerUser";
import {
  queryContainerProjectionItem,
  queryContainerWriterProjectionRequest,
} from "../../../test/helpers/servedWriterProjection";
import { readProjectionAccessEvent } from "../../keyingProjectionRecords";
import { routeApp } from "../../routeApp";
import { withRequestTwoFactorStanding } from "../../utils/requestTwoFactorStanding";
import { runQueryContainerWriterProjectionsWorkflow } from "../../workflows/containers/queryWriterProjections";

const PROOFS = { includeDeletionProofs: true };
const PLAIN = {
  code: "container_not_found",
  error: "Container not found",
  status: 404,
} as const;

async function signedDeletion() {
  const fixture = await grantedChild();
  return { ...fixture, request: await fixture.remove() };
}

async function servedDeletion(containerId: string, user: TestUser) {
  const item = await queryContainerProjectionItem(
    containerId,
    user.token,
    PROOFS,
  );
  invariant("failure" in item, "expected a deleted container");
  expect(item.failure).toEqual(PLAIN);
  return item.deletion;
}

test("an admin who came after the deletion gets a proof that verifies", async () => {
  const { containerId, groupId, organizationId, owner, path, request } =
    await signedDeletion();
  const later = await registeredUser();
  await addUserToAdminGroup({ actor: owner, member: later, organizationId });

  for (const admin of [owner, later]) {
    const proof = await servedDeletion(containerId, admin);
    invariant(proof, "expected a proof");
    expect<unknown>(proof.event).toEqual(request.event);
    expect(proof.path.map((bundle) => bundle.manifestHash)).toEqual(
      path.map((bundle) => bundle.manifestHash),
    );
    // Every older state of the path that its manifests name comes along.
    const served = new Set(
      proof.containerManifestHistory.map((bundle) => bundle.manifestHash),
    );
    for (const bundle of [...proof.path, ...proof.containerManifestHistory]) {
      const previous =
        asVerifiedContainerManifest(bundle).state.previousManifestHash;
      if (previous !== null) expect(served.has(previous)).toBe(true);
    }
    expect(
      proof.policyEvidence.groups.map(({ head }) => head.principalId),
    ).toContain(groupId);

    const signed = await verifySignedAccessEvent({
      body: readKeyingCanonicalJson(proof.body, "served body"),
      event: readProjectionAccessEvent(
        proof.event,
        "served event",
        (message) => new Error(message),
      ),
      signerPublicKey: owner.signing.signingPublicKey,
    });
    invariant(signed.ok, "expected the admin's signature");
    const verified = await verifyContainerDeleteEvent({
      authorizingContainerPath: proof.path.map(asVerifiedContainerManifest),
      event: signed.value,
      expectedContainerId: containerId,
      principalPolicies: await loadPrincipalPoliciesForContainerPath(
        proof.path,
      ),
    });
    expect(verified.ok).toBe(true);
  }
});

test("the histories of a proof are read as an organization member", async () => {
  const { containerId, owner } = await signedDeletion();
  const proof = await servedDeletion(containerId, owner);
  invariant(proof?.policyEvidence.organization, "expected policy evidence");
  const { groups, organization } = proof.policyEvidence;
  const outsider = await registeredUser();
  for (const { grant } of [organization, ...groups]) {
    const read = (user: TestUser) =>
      routeApp.request(
        `/principals/history?grant=${encodeURIComponent(grant)}`,
        { headers: { Authorization: `Bearer ${user.token}` } },
      );
    expect((await read(owner)).status).toBe(200);
    expect((await read(outsider)).status).toBe(403);
  }
});

/** A signed deletion, a member who is no admin, and somebody from elsewhere. */
async function deletionAmongOthers() {
  const fixture = await signedDeletion();
  const member = await registeredUser();
  await joinOrg(fixture.organizationId, fixture.owner, member);
  return { ...fixture, member, outsider: await registeredUser() };
}

test("a damaged member list tells nobody else of a proof", async () => {
  const { containerId, member, outsider, owner } = await deletionAmongOthers();
  await db
    .update(principalMembershipProjection)
    .set({ role: "admin" })
    .where(eq(principalMembershipProjection.userId, member.userId));
  for (const user of [member, outsider]) {
    expect(await servedDeletion(containerId, user)).toBeUndefined();
  }
  const item = await queryContainerProjectionItem(
    containerId,
    owner.token,
    PROOFS,
  );
  expect(item).toMatchObject({ failure: { status: 409 } });
});

test("nobody else learns that a proof exists", async () => {
  const { containerId, member, outsider, owner } = await deletionAmongOthers();
  for (const user of [member, outsider]) {
    expect(await servedDeletion(containerId, user)).toBeUndefined();
  }
  // An admin gets it only on request: older clients refuse an unknown field.
  expect(await queryContainerProjectionItem(containerId, owner.token)).toEqual({
    containerId,
    failure: PLAIN,
  });
});

test("a folder without a group and a deletion without its event have no proof", async () => {
  const { containerId, owner, root } = await signedDeletion();
  // Before deletions were signed, a folder went without leaving an event.
  await db
    .delete(accessEvents)
    .where(
      and(
        eq(accessEvents.objectId, containerId),
        eq(accessEvents.eventType, "container.delete"),
      ),
    );
  expect(await servedDeletion(containerId, owner)).toBeUndefined();

  const ungranted = await createChildContainer({ parent: root, signer: owner });
  const request = await buildContainerDeleteRequest({
    path: [root.bundle, ungranted.accessManifest],
    signer: owner,
  });
  expect(
    (await postContainerDelete(ungranted.containerId, owner, request)).status,
  ).toBe(200);
  // Checking the leaf's last state is enough: ancestor history is never walked.
  await db
    .delete(accessManifests)
    .where(eq(accessManifests.manifestHash, root.bundle.manifestHash));
  expect(await servedDeletion(ungranted.containerId, owner)).toBeUndefined();
});

/** A signed deletion and a live folder beside it, asked for in one request. */
async function deletionBesideLive() {
  const fixture = await signedDeletion();
  const { containerId, owner, root } = fixture;
  const live = await createChildContainer({ parent: root, signer: owner });
  const query = async () => {
    const response = await queryContainerWriterProjectionRequest(
      containerId,
      owner.token,
      { ...PROOFS, containerIds: [live.containerId, containerId] },
    );
    expect(response.status, await response.clone().text()).toBe(200);
    const wire = await response.json();
    invariant(isQueryContainerWriterProjectionsWireResponse(wire), "wire");
    return wire;
  };
  return { ...fixture, live, query };
}

test("a live folder in the same batch is served beside a proof", async () => {
  const { organizationId, query } = await deletionBesideLive();
  const wire = await query();
  expect(Object.keys(wire.policyEvidenceByOrganization)).toEqual([
    organizationId,
  ]);
  const items = decodeContainerWriterProjectionBatch(wire);
  expect(items?.map((item) => "projection" in item)).toEqual([true, false]);
  expect(items?.[1]).toHaveProperty("deletion");
});

test("an admin without the required second factor gets the plain answer", async () => {
  const { containerId, live, organizationId, owner } =
    await deletionBesideLive();
  const query = (twoFactorVerified: boolean) =>
    withRequestTwoFactorStanding(
      {
        twoFactorRequiredOrganizationIds: [organizationId],
        twoFactorVerified,
      },
      () =>
        runQueryContainerWriterProjectionsWorkflow(db, {
          ...PROOFS,
          containerIds: [live.containerId, containerId],
          userId: owner.userId,
        }),
    );
  const [served, refused] = (await query(false)).results;
  expect(served).toHaveProperty("projection");
  expect(refused).toEqual({ containerId, failure: PLAIN });
  expect((await query(true)).results[1]).toHaveProperty("deletion");
});

const DAMAGES = {
  "a lost older state": async ({ older }) => {
    await db
      .delete(accessManifests)
      .where(eq(accessManifests.manifestHash, older));
  },
  "an older state of another organization": async ({ older }) => {
    await db
      .update(accessManifests)
      .set({ organizationId: crypto.randomUUID() })
      .where(eq(accessManifests.manifestHash, older));
  },
  "an event without its path": async ({ containerId }) => {
    await db
      .update(accessEvents)
      .set({ body: { eventType: "container.delete" } })
      .where(
        and(
          eq(accessEvents.objectId, containerId),
          eq(accessEvents.eventType, "container.delete"),
        ),
      );
  },
} satisfies Record<
  string,
  (at: {
    readonly containerId: string;
    readonly older: string;
  }) => Promise<void>
>;

for (const [name, damage] of Object.entries(DAMAGES)) {
  test(`a proof with ${name} is reported for that folder alone`, async () => {
    const { containerId, live, path, query } = await deletionBesideLive();
    const [last] = path.slice(-1);
    invariant(last, "expected the deleted folder");
    const older = asVerifiedContainerManifest(last).state.previousManifestHash;
    invariant(older, "expected an older state");
    await damage({ containerId, older });
    const { results } = await query();
    expect(results[0]).toMatchObject({
      containerId: live.containerId,
      projection: {},
    });
    expect(results[1]).toEqual({
      containerId,
      failure: {
        code: "container_projection_state_invalid",
        error: expect.any(String),
        status: 409,
      },
    });
  });
}
