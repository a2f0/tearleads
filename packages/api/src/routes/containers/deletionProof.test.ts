import { expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import { accessManifests } from "@tearleads/api-shared/schema";
import {
  makeVerifiedAccessEvent,
  readKeyingCanonicalJson,
  verifyContainerDeleteEvent,
} from "@tearleads/crypto";
import type { TestUser } from "@tearleads/test-utils";
import {
  decodeContainerWriterProjectionBatch,
  isQueryContainerWriterProjectionsWireResponse,
} from "@tearleads/validators/response";
import { eq } from "drizzle-orm";
import invariant from "invariant";
import {
  buildContainerDeleteRequest,
  postContainerDelete,
} from "../../../test/helpers/containerDelete";
import { grantedChild } from "../../../test/helpers/grantedChildContainer";
import { createChildContainer } from "../../../test/helpers/keyingWriterProjectionChild";
import {
  asVerifiedContainerManifest,
  loadPrincipalPoliciesForContainerPath,
} from "../../../test/helpers/keyingWriterProjectionKit";
import { addUserToAdminGroup } from "../../../test/helpers/organizationAdmin";
import { joinOrg } from "../../../test/helpers/organizationMembership";
import { registeredUser } from "../../../test/helpers/registerUser";
import {
  queryContainerProjectionItem,
  queryContainerWriterProjectionRequest,
} from "../../../test/helpers/servedWriterProjection";
import { getStoredAccessEventByObjectType } from "../../access/read/accessManifestStore";
import { routeApp } from "../../routeApp";

const PROOFS = { includeDeletionProofs: true };
const PLAIN = {
  code: "container_not_found",
  error: "Container not found",
  status: 404,
} as const;

async function signedDeletion() {
  const fixture = await grantedChild();
  const { containerId, owner, path } = fixture;
  const request = await buildContainerDeleteRequest({ path, signer: owner });
  const response = await postContainerDelete(containerId, owner, request);
  expect(response.status, await response.clone().text()).toBe(200);
  return { ...fixture, request };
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

    const stored = await getStoredAccessEventByObjectType({
      eventType: "container.delete",
      executor: db,
      objectId: containerId,
      objectKind: "container",
    });
    invariant(stored, "expected the stored event");
    const verified = await verifyContainerDeleteEvent({
      authorizingContainerPath: proof.path.map(asVerifiedContainerManifest),
      event: makeVerifiedAccessEvent({
        body: readKeyingCanonicalJson(proof.body, "served body"),
        event: stored.event,
        eventHash: stored.eventHash,
      }),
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

test("nobody else learns that a proof exists", async () => {
  const { containerId, organizationId, owner } = await signedDeletion();
  const member = await registeredUser();
  await joinOrg(organizationId, owner, member);
  const outsider = await registeredUser();
  for (const user of [member, outsider]) {
    expect(await servedDeletion(containerId, user)).toBeUndefined();
  }
  // An admin gets it only on request: older clients refuse an unknown field.
  expect(await queryContainerProjectionItem(containerId, owner.token)).toEqual({
    containerId,
    failure: PLAIN,
  });
});

test("a folder without a group and an unsigned deletion have no proof", async () => {
  const { containerId, owner, remove, root } = await grantedChild();
  await remove();
  expect(await servedDeletion(containerId, owner)).toBeUndefined();

  const ungranted = await createChildContainer({ parent: root, signer: owner });
  const request = await buildContainerDeleteRequest({
    path: [root.bundle, ungranted.accessManifest],
    signer: owner,
  });
  expect(
    (await postContainerDelete(ungranted.containerId, owner, request)).status,
  ).toBe(200);
  expect(await servedDeletion(ungranted.containerId, owner)).toBeUndefined();
});

test("a live folder in the same batch is served beside a proof", async () => {
  const { containerId, organizationId, owner, root } = await signedDeletion();
  const live = await createChildContainer({ parent: root, signer: owner });
  const response = await routeApp.request(
    "/containers/writer-projections/query",
    {
      body: JSON.stringify({
        containerIds: [live.containerId, containerId],
        ...PROOFS,
      }),
      headers: {
        Authorization: `Bearer ${owner.token}`,
        "Content-Type": "application/json",
      },
      method: "POST",
    },
  );
  const wire = await response.json();
  invariant(isQueryContainerWriterProjectionsWireResponse(wire), "wire");
  expect(Object.keys(wire.policyEvidenceByOrganization)).toEqual([
    organizationId,
  ]);
  const items = decodeContainerWriterProjectionBatch(wire);
  expect(items?.map((item) => "projection" in item)).toEqual([true, false]);
  expect(items?.[1]).toHaveProperty("deletion");
});

test("a proof with a lost state is reported for that folder alone", async () => {
  const { containerId, owner, path } = await signedDeletion();
  const [last] = path.slice(-1);
  invariant(last, "expected the deleted folder");
  const previous = asVerifiedContainerManifest(last).state.previousManifestHash;
  invariant(previous, "expected an older state");
  await db
    .delete(accessManifests)
    .where(eq(accessManifests.manifestHash, previous));
  const response = await queryContainerWriterProjectionRequest(
    containerId,
    owner.token,
    PROOFS,
  );
  expect(response.status).toBe(200);
  expect((await response.json()).results).toEqual([
    {
      containerId,
      failure: {
        code: "container_projection_state_invalid",
        error: "Access manifest dependency missing",
        status: 409,
      },
    },
  ]);
});
