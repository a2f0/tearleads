import { expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import { containers, principalStates } from "@tearleads/api-shared/schema";
import { and, eq } from "drizzle-orm";
import invariant from "invariant";
import { buildContainerGrantRequest } from "../../../test/helpers/containers/containerGrantMutation";
import { postMutation } from "../../../test/helpers/containers/containerMutationRoutes";
import { arrangeOwnerRoot } from "../../../test/helpers/containers/createFixtures";
import {
  createDocumentInChildContainer,
  queryContainerProjectionBatch,
  queryDocumentProjectionBatch,
} from "../../../test/helpers/containers/projectionFixtures";
import { createChildContainer } from "../../../test/helpers/keyingWriterProjectionChild";
import {
  accessManifestFromContainerResponse,
  kekStateFromContainerResponse,
} from "../../../test/helpers/keyingWriterProjectionKit";
import { registeredUser } from "../../../test/helpers/registerUser";
import { routeApp } from "../../routeApp";

function readPrincipalHistoryGrant(token: string, grant: string) {
  return routeApp.request(
    `/principals/history?grant=${encodeURIComponent(grant)}`,
    { headers: { Authorization: `Bearer ${token}` } },
  );
}

test("batch policy-history grants exclude unauthorized items and survive sibling loss until all authorized siblings are gone", async () => {
  const { organizationId, owner, root } = await arrangeOwnerRoot();
  const member = await registeredUser();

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
  for (const child of [sharedChildA, sharedChildB]) {
    const childBundle = await accessManifestFromContainerResponse(child);
    const res = await postMutation({
      path: `/containers/${child.containerId}/share`,
      request: await buildContainerGrantRequest({
        parentKekState: root.kekState,
        previous: childBundle,
        previousContainerPath: [root.bundle, childBundle],
        previousKekState: await kekStateFromContainerResponse(child),
        recipient: member,
        signer: owner,
      }),
      token: owner.token,
    });
    expect(res.status).toBe(200);
  }

  const { wire } = await queryContainerProjectionBatch(member.token, {
    containerIds: [
      privateChild.containerId,
      sharedChildA.containerId,
      sharedChildB.containerId,
    ],
  });
  expect(wire.results[0]).toMatchObject({
    containerId: privateChild.containerId,
    failure: { status: 403 },
  });

  const orgEvidence = wire.policyEvidenceByOrganization[organizationId];
  const grant = orgEvidence?.organization?.grant;
  const groupGrant = orgEvidence?.groups[0]?.grant;
  invariant(typeof grant === "string", "expected organization history grant");
  invariant(typeof groupGrant === "string", "expected group history grant");

  const readHistory = (grantToken = grant) =>
    readPrincipalHistoryGrant(member.token, grantToken);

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
  const { organizationId, owner, root } = await arrangeOwnerRoot();
  const childA = await createChildContainer({ parent: root, signer: owner });
  const childB = await createChildContainer({ parent: root, signer: owner });
  const docA = await createDocumentInChildContainer({
    child: childA,
    owner,
    root,
  });
  const docB = await createDocumentInChildContainer({
    child: childB,
    owner,
    root,
  });

  const { wire: docWire } = await queryDocumentProjectionBatch(owner.token, {
    documentIds: [docA.id, docB.id],
  });
  const docGrant =
    docWire.policyEvidenceByOrganization[organizationId]?.organization?.grant;
  invariant(typeof docGrant === "string", "expected document org grant");

  // Deleting docA's linked container childA causes a 404 on childA, which
  // multi-document grant verification skips so docB's live link keeps it valid.
  await db.delete(containers).where(eq(containers.id, childA.containerId));
  expect((await readPrincipalHistoryGrant(owner.token, docGrant)).status).toBe(
    200,
  );

  await db.delete(containers).where(eq(containers.id, childB.containerId));
  expect((await readPrincipalHistoryGrant(owner.token, docGrant)).status).toBe(
    403,
  );

  // Organization-level policy failure turns items into per-item failures without 500.
  await db
    .delete(principalStates)
    .where(
      and(
        eq(principalStates.principalType, "organization"),
        eq(principalStates.principalId, organizationId),
      ),
    );
  const { wire: brokenWire } = await queryContainerProjectionBatch(
    owner.token,
    {
      containerIds: [root.kekState.containerId],
    },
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
