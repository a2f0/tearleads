import { expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import { containers, principalStates } from "@tearleads/api-shared/schema";
import { createTestUser } from "@tearleads/test-utils";
import {
  isQueryContainerWriterProjectionsWireResponse,
  isQueryDocumentWriterProjectionsWireResponse,
} from "@tearleads/validators/response";
import { and, eq } from "drizzle-orm";
import invariant from "invariant";
import { authenticate } from "../../../test/helpers/authenticate";
import { buildContainerGrantRequest } from "../../../test/helpers/containerGrantMutation";
import { createChildContainer } from "../../../test/helpers/keyingWriterProjectionChild";
import {
  accessManifestFromContainerResponse,
  asVerifiedContainerManifest,
  bootstrapRoot,
  createDocument,
  kekStateFromContainerResponse,
} from "../../../test/helpers/keyingWriterProjectionKit";
import { registerUser } from "../../../test/helpers/registerUser";
import { routeApp } from "../../routeApp";

async function shareChildWithMember(input: {
  readonly child: Awaited<ReturnType<typeof createChildContainer>>;
  readonly member: ReturnType<typeof createTestUser>;
  readonly owner: ReturnType<typeof createTestUser>;
  readonly root: Awaited<ReturnType<typeof bootstrapRoot>>;
}) {
  const childBundle = await accessManifestFromContainerResponse(input.child);
  const childKek = await kekStateFromContainerResponse(input.child);
  const grantReq = await buildContainerGrantRequest({
    parentKekState: input.root.kekState,
    previous: childBundle,
    previousContainerPath: [input.root.bundle, childBundle],
    previousKekState: childKek,
    recipient: input.member,
    signer: input.owner,
  });
  const res = await routeApp.request(
    `/containers/${input.child.containerId}/share`,
    {
      body: JSON.stringify(grantReq),
      headers: {
        Authorization: `Bearer ${input.owner.token}`,
        "Content-Type": "application/json",
      },
      method: "POST",
    },
  );
  expect(res.status).toBe(200);
}

test("batch policy-history grants exclude unauthorized items and survive sibling loss until all authorized siblings are gone", async () => {
  const owner = createTestUser();
  await registerUser(owner);
  await authenticate(owner);
  const root = await bootstrapRoot(owner);

  const member = createTestUser();
  await registerUser(member);
  await authenticate(member);

  const privateChild = await createChildContainer({
    parent: root,
    signer: owner,
  });
  const sharedChildA = await createChildContainer({
    parent: root,
    signer: owner,
  });
  const sharedChildB = await createChildContainer({
    parent: root,
    signer: owner,
  });
  await shareChildWithMember({ child: sharedChildA, member, owner, root });
  await shareChildWithMember({ child: sharedChildB, member, owner, root });

  const batchRes = await routeApp.request(
    "/containers/writer-projections/query",
    {
      body: JSON.stringify({
        containerIds: [
          privateChild.containerId,
          sharedChildA.containerId,
          sharedChildB.containerId,
        ],
      }),
      headers: {
        Authorization: `Bearer ${member.token}`,
        "Content-Type": "application/json",
      },
      method: "POST",
    },
  );
  expect(batchRes.status).toBe(200);
  const wire = await batchRes.json();
  invariant(
    isQueryContainerWriterProjectionsWireResponse(wire),
    "expected valid batch response",
  );
  expect(wire.results[0]).toMatchObject({
    containerId: privateChild.containerId,
    failure: { status: 403 },
  });

  const orgId = asVerifiedContainerManifest(root.bundle).state.organizationId;
  const orgEvidence = wire.policyEvidenceByOrganization[orgId];
  const grant = orgEvidence?.organization?.grant;
  const groupGrant = orgEvidence?.groups[0]?.grant;
  invariant(typeof grant === "string", "expected organization history grant");
  invariant(typeof groupGrant === "string", "expected group history grant");

  const readHistory = (token = grant) =>
    routeApp.request(`/principals/history?grant=${encodeURIComponent(token)}`, {
      headers: { Authorization: `Bearer ${member.token}` },
    });

  expect((await readHistory()).status).toBe(200);
  expect((await readHistory(groupGrant)).status).toBe(200);

  // Losing access to sharedChildA must NOT break sharedChildB's org or group grant.
  await db
    .delete(containers)
    .where(eq(containers.id, sharedChildA.containerId));
  expect((await readHistory()).status).toBe(200);
  expect((await readHistory(groupGrant)).status).toBe(200);

  // Once sharedChildB is also gone, privateChild (unauthorized in the batch)
  // must NOT keep either the org or group grant alive.
  await db
    .delete(containers)
    .where(eq(containers.id, sharedChildB.containerId));
  expect((await readHistory()).status).toBe(403);
  expect((await readHistory(groupGrant)).status).toBe(403);
});

test("document batch policy-history grants survive a deleted linked container on an earlier sibling and org policy failures map per item", async () => {
  const owner = createTestUser();
  await registerUser(owner);
  await authenticate(owner);
  const root = await bootstrapRoot(owner);
  const childA = await createChildContainer({ parent: root, signer: owner });
  const childB = await createChildContainer({ parent: root, signer: owner });
  const childABundle = await accessManifestFromContainerResponse(childA);
  const childAKek = await kekStateFromContainerResponse(childA);
  const childBBundle = await accessManifestFromContainerResponse(childB);
  const childBKek = await kekStateFromContainerResponse(childB);

  const docA = await createDocument({
    containerPath: [root.bundle, childABundle],
    owner,
    root: {
      bundle: childABundle,
      kekState: childAKek,
      principalPolicies: root.principalPolicies,
    },
  });
  const docB = await createDocument({
    containerPath: [root.bundle, childBBundle],
    owner,
    root: {
      bundle: childBBundle,
      kekState: childBKek,
      principalPolicies: root.principalPolicies,
    },
  });

  const docBatchRes = await routeApp.request(
    "/documents/writer-projections/query",
    {
      body: JSON.stringify({ documentIds: [docA.id, docB.id] }),
      headers: {
        Authorization: `Bearer ${owner.token}`,
        "Content-Type": "application/json",
      },
      method: "POST",
    },
  );
  expect(docBatchRes.status).toBe(200);
  const docWire = await docBatchRes.json();
  invariant(
    isQueryDocumentWriterProjectionsWireResponse(docWire),
    "expected valid document batch response",
  );
  const orgId = asVerifiedContainerManifest(root.bundle).state.organizationId;
  const docGrant =
    docWire.policyEvidenceByOrganization[orgId]?.organization?.grant;
  invariant(typeof docGrant === "string", "expected document org grant");

  const readDocHistory = () =>
    routeApp.request(
      `/principals/history?grant=${encodeURIComponent(docGrant)}`,
      { headers: { Authorization: `Bearer ${owner.token}` } },
    );

  // Deleting docA's linked container childA causes a 404 on childA, which
  // multi-document grant verification skips so docB's live link keeps it valid.
  await db.delete(containers).where(eq(containers.id, childA.containerId));
  expect((await readDocHistory()).status).toBe(200);

  await db.delete(containers).where(eq(containers.id, childB.containerId));
  expect((await readDocHistory()).status).toBe(403);

  // Organization-level policy failure turns items into per-item failures without 500.
  await db
    .delete(principalStates)
    .where(
      and(
        eq(principalStates.principalType, "organization"),
        eq(principalStates.principalId, orgId),
      ),
    );
  const brokenPolicyRes = await routeApp.request(
    "/containers/writer-projections/query",
    {
      body: JSON.stringify({ containerIds: [root.kekState.containerId] }),
      headers: {
        Authorization: `Bearer ${owner.token}`,
        "Content-Type": "application/json",
      },
      method: "POST",
    },
  );
  expect(brokenPolicyRes.status).toBe(200);
  const brokenWire = await brokenPolicyRes.json();
  invariant(
    isQueryContainerWriterProjectionsWireResponse(brokenWire),
    "expected per-item failure response",
  );
  expect(brokenWire.results[0]).toEqual({
    containerId: root.kekState.containerId,
    failure: {
      code: "container_projection_state_invalid",
      error: "Projection organization policy missing",
      status: 409,
    },
  });
});
