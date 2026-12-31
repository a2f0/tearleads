import { describe, expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import {
  documentContentKeyEpochs,
  documentContentKeyTargets,
  transparencyLogEntries,
  transparencyLogPendingLeaves,
} from "@tearleads/api-shared/schema";
import {
  isQueryContainerWriterProjectionsWireResponse,
  isQueryDocumentWriterProjectionsWireResponse,
} from "@tearleads/validators/response";
import { and, eq, inArray } from "drizzle-orm";
import invariant from "invariant";
import { createOrganizationRequestBody } from "../../../test/helpers/api";
import {
  buildCreateRequest,
  withMetadataDocumentForCreate,
} from "../../../test/helpers/containers/containerCreateRequests";
import { loadPrincipalPoliciesForContainerPaths } from "../../../test/helpers/containers/containerMutationRotations";
import {
  accessManifestFromContainerResponse,
  asVerifiedContainerManifest,
  bootstrapRoot,
  kekStateFromContainerResponse,
} from "../../../test/helpers/keyingWriterProjectionKit";
import { createGroupRequest } from "../../../test/helpers/organizations/organizationGroup";
import { loadVerifiedPrincipalPolicy } from "../../../test/helpers/principals/principalPolicy";
import {
  buildManagedGroupGrantMutation,
  signGroupSuccessor,
  submitSuccessor,
} from "../../../test/helpers/principals/rotatedReadGroupGrant";
import {
  createWitnessedTransparencyRouteApp,
  registerActorInTransparencyLog,
  transparencyAuthHeaders,
  verifyProofEnvelopeInRust,
} from "../../../test/helpers/transparencyProofFixtures";
import { createRouteApp } from "../../routeApp";
import { createContainerWithMetadataDocument } from "../../services/containers/mutations";
import { queryDocumentWriterProjections } from "../../services/documents/writerProjection";
import { getDefaultApiServiceRuntime } from "../../services/runtime";
import { withActiveTransparencyLogId } from "../../workflows/transparency/activeLog";
import { provisionTestTransparencyLog } from "../../workflows/transparency/sequencerWitness.testFixtures";

async function buildChildWithMetadataBody(
  root: Awaited<ReturnType<typeof bootstrapRoot>>,
  alice: Awaited<ReturnType<typeof registerActorInTransparencyLog>>,
) {
  const containerId = crypto.randomUUID();
  const body = await withMetadataDocumentForCreate({
    container: await buildCreateRequest({
      containerId,
      parent: root.bundle,
      parentKekState: root.kekState,
      signer: alice,
    }),
    parent: root.bundle,
    signer: alice,
  });
  return { body, containerId };
}

async function deleteLoggedObjectKey(logId: string, objectKey: string) {
  await db
    .delete(transparencyLogEntries)
    .where(
      and(
        eq(transparencyLogEntries.logId, logId),
        eq(transparencyLogEntries.objectKey, objectKey),
      ),
    );
  await db
    .delete(transparencyLogPendingLeaves)
    .where(
      and(
        eq(transparencyLogPendingLeaves.logId, logId),
        eq(transparencyLogPendingLeaves.objectKey, objectKey),
      ),
    );
}

describe("Gate 3 Slice 6a batch projection quarantine and policy isolation", () => {
  test("isolates unlogged items as per-item 409, isolates metadataDocumentFailure, and preserves 503 on unwitnessed logs", async () => {
    const { app, provisioned, witness } =
      await createWitnessedTransparencyRouteApp("s6a-batch-iso", 0x91);
    const alice = await registerActorInTransparencyLog(app);
    const root = await bootstrapRoot(alice);
    const noLogApp = createRouteApp({
      runtime: { ...getDefaultApiServiceRuntime(), transparencyLogId: null },
    });

    const createChildOn = async (
      targetApp: ReturnType<typeof createRouteApp>,
    ) => {
      const { body, containerId } = await buildChildWithMetadataBody(
        root,
        alice,
      );
      const res = await targetApp.request(
        "/containers/with-metadata-document",
        {
          body: JSON.stringify(body),
          headers: transparencyAuthHeaders(alice.token, undefined, true),
          method: "POST",
        },
      );
      expect(res.status, await res.clone().text()).toBe(200);
      const created = await res.json();
      return {
        containerId,
        metadataDocumentId: created.metadataDocument.id as string,
      };
    };

    const healthy = await createChildOn(app);
    const unlogged = await createChildOn(noLogApp);

    // 1. Mixed container batch returns 200 with healthy proved and unlogged 409.
    const containerRes = await app.request(
      "/containers/writer-projections/query",
      {
        body: JSON.stringify({
          containerIds: [healthy.containerId, unlogged.containerId],
          includeMetadataDocument: true,
        }),
        headers: transparencyAuthHeaders(alice.token, undefined, true),
        method: "POST",
      },
    );
    expect(containerRes.status, await containerRes.clone().text()).toBe(200);
    const containerWire = await containerRes.json();
    expect(isQueryContainerWriterProjectionsWireResponse(containerWire)).toBe(
      true,
    );
    expect(
      containerWire.results.find(
        (e: { containerId: string }) => e.containerId === healthy.containerId,
      ).metadataDocument?.documentId,
    ).toBe(healthy.metadataDocumentId);
    expect(
      containerWire.results.find(
        (e: { containerId: string }) => e.containerId === unlogged.containerId,
      ).failure?.status,
    ).toBe(409);
    await verifyProofEnvelopeInRust({
      envelope: containerWire.transparencyProof,
      minInclusions: 4,
      provisioned,
      witness,
    });

    // 2. Mixed document batch returns 200 with healthy proved and unlogged 409.
    const docRes = await app.request("/documents/writer-projections/query", {
      body: JSON.stringify({
        documentIds: [healthy.metadataDocumentId, unlogged.metadataDocumentId],
      }),
      headers: transparencyAuthHeaders(alice.token, undefined, true),
      method: "POST",
    });
    expect(docRes.status, await docRes.clone().text()).toBe(200);
    const docWire = await docRes.json();
    expect(isQueryDocumentWriterProjectionsWireResponse(docWire)).toBe(true);
    expect(
      "projection" in
        docWire.results.find(
          (e: { documentId: string }) =>
            e.documentId === healthy.metadataDocumentId,
        ),
    ).toBe(true);
    expect(
      docWire.results.find(
        (e: { documentId: string }) =>
          e.documentId === unlogged.metadataDocumentId,
      ).failure?.status,
    ).toBe(409);
    await verifyProofEnvelopeInRust({
      envelope: docWire.transparencyProof,
      minInclusions: 4,
      provisioned,
      witness,
    });

    // 3. Provable container with unprovable metadata doc DEK keeps container
    //    projection and isolates only `metadataDocumentFailure` as 409.
    const metaBroken = await createChildOn(app);
    const orgId = asVerifiedContainerManifest(root.bundle).state.organizationId;
    await deleteLoggedObjectKey(
      provisioned.logId,
      `dek:${orgId}:${metaBroken.metadataDocumentId}`,
    );
    const metaRes = await app.request("/containers/writer-projections/query", {
      body: JSON.stringify({
        containerIds: [metaBroken.containerId],
        includeMetadataDocument: true,
      }),
      headers: transparencyAuthHeaders(alice.token, undefined, true),
      method: "POST",
    });
    expect(metaRes.status, await metaRes.clone().text()).toBe(200);
    const metaWire = await metaRes.json();
    expect(isQueryContainerWriterProjectionsWireResponse(metaWire)).toBe(true);
    expect("projection" in metaWire.results[0]).toBe(true);
    expect(metaWire.results[0].metadataDocument).toBeUndefined();
    expect(metaWire.results[0].metadataDocumentFailure?.status).toBe(409);
    await verifyProofEnvelopeInRust({
      envelope: metaWire.transparencyProof,
      minInclusions: 3,
      provisioned,
      witness,
    });

    // 4. Unwitnessed log fails the entire batch with 503 (never per-item 409).
    const unwitLog = await provisionTestTransparencyLog({
      c2spFillByte: 0x95,
      prefix: "s6a-batch-503",
    });
    const unwitApp = createRouteApp({
      runtime: {
        ...getDefaultApiServiceRuntime(),
        transparencyLogId: unwitLog.logId,
        transparencySigningKeys: new Map([
          [unwitLog.logId, unwitLog.signingKey],
        ]),
      },
    });
    for (const [path, payload] of [
      [
        "/containers/writer-projections/query",
        { containerIds: [healthy.containerId] },
      ],
      [
        "/documents/writer-projections/query",
        { documentIds: [healthy.metadataDocumentId] },
      ],
    ] as const) {
      const res = await unwitApp.request(path, {
        body: JSON.stringify(payload),
        headers: transparencyAuthHeaders(alice.token, undefined, true),
        method: "POST",
      });
      expect(res.status, `${path}: ${await res.clone().text()}`).toBe(503);
    }
  });

  test("drains pending sibling leaves when a purged sibling triggers 409 before envelope drain", async () => {
    const { app, provisioned, witness } =
      await createWitnessedTransparencyRouteApp("s6a-purge-race", 0x96);
    const alice = await registerActorInTransparencyLog(app);
    const root = await bootstrapRoot(alice);
    const baseRuntime = getDefaultApiServiceRuntime();

    const purgedRes = await app.request("/containers/with-metadata-document", {
      body: JSON.stringify(
        (await buildChildWithMetadataBody(root, alice)).body,
      ),
      headers: transparencyAuthHeaders(alice.token, undefined, true),
      method: "POST",
    });
    expect(purgedRes.status).toBe(200);
    const purgedDocId = (await purgedRes.json()).metadataDocument.id as string;

    // Commit `pendingDocId` via the service under `withActiveTransparencyLogId`
    // so its leaves sit in `transparency_log_pending_leaves` undrained.
    const pendingCreated = await withActiveTransparencyLogId(
      provisioned.logId,
      async () =>
        createContainerWithMetadataDocument(baseRuntime, {
          fingerprint: alice.fingerprint,
          request: (await buildChildWithMetadataBody(root, alice)).body,
          userId: alice.userId,
        }),
    );
    const pendingDocId = pendingCreated.response.metadataDocument.id;
    const pendingRows = await db
      .select({ pendingSeq: transparencyLogPendingLeaves.pendingSeq })
      .from(transparencyLogPendingLeaves)
      .where(
        and(
          eq(transparencyLogPendingLeaves.logId, provisioned.logId),
          eq(transparencyLogPendingLeaves.status, "pending"),
        ),
      );
    expect(pendingRows.length).toBeGreaterThan(0);

    // Simulate a mid-request purge deleting `purgedDocId`'s DEK row right after
    // the projection transaction reads it, before the fast-path leaf loader runs.
    let simulatedPurgeDone = false;
    const racingRuntime = {
      ...baseRuntime,
      db: new Proxy(baseRuntime.db, {
        get(target, prop, receiver) {
          if (prop === "transaction") {
            return async (...args: Parameters<typeof target.transaction>) => {
              const result = await target.transaction(...args);
              if (!simulatedPurgeDone) {
                simulatedPurgeDone = true;
                const epochs = await target
                  .select({ id: documentContentKeyEpochs.id })
                  .from(documentContentKeyEpochs)
                  .where(eq(documentContentKeyEpochs.documentId, purgedDocId));
                if (epochs.length > 0) {
                  await target.delete(documentContentKeyTargets).where(
                    inArray(
                      documentContentKeyTargets.documentContentKeyEpochId,
                      epochs.map((row) => row.id),
                    ),
                  );
                }
                await target
                  .delete(documentContentKeyEpochs)
                  .where(eq(documentContentKeyEpochs.documentId, purgedDocId));
              }
              return result;
            };
          }
          return Reflect.get(target, prop, receiver);
        },
      }),
      transparencyLogId: provisioned.logId,
      transparencySigningKeys: new Map([
        [provisioned.logId, provisioned.signingKey],
      ]),
    };

    const wire = await queryDocumentWriterProjections(racingRuntime, {
      documentIds: [purgedDocId, pendingDocId],
      userId: alice.userId,
    });
    expect(isQueryDocumentWriterProjectionsWireResponse(wire)).toBe(true);
    const purgedItem = wire.results.find((r) => r.documentId === purgedDocId);
    const pendingItem = wire.results.find((r) => r.documentId === pendingDocId);
    expect(
      purgedItem && "failure" in purgedItem && purgedItem.failure.status,
    ).toBe(409);
    expect(pendingItem && "projection" in pendingItem).toBe(true);
    await verifyProofEnvelopeInRust({
      envelope: wire.transparencyProof,
      minInclusions: 4,
      provisioned,
      witness,
    });
  });

  test("isolates unprovable group heads within an org and unprovable org policies across a two-org batch", async () => {
    const { app, provisioned, witness } =
      await createWitnessedTransparencyRouteApp("s6a-pol-iso", 0x99);
    const alice = await registerActorInTransparencyLog(app);
    const root = await bootstrapRoot(alice);
    const org1Id = asVerifiedContainerManifest(root.bundle).state
      .organizationId;
    const noLogApp = createRouteApp({
      runtime: { ...getDefaultApiServiceRuntime(), transparencyLogId: null },
    });

    const createLogged = async () => {
      const { body, containerId } = await buildChildWithMetadataBody(
        root,
        alice,
      );
      const res = await app.request("/containers/with-metadata-document", {
        body: JSON.stringify(body),
        headers: transparencyAuthHeaders(alice.token, undefined, true),
        method: "POST",
      });
      expect(res.status).toBe(200);
      const created = await res.json();
      return {
        bundle: await accessManifestFromContainerResponse(created.container),
        containerId,
        kek: await kekStateFromContainerResponse(created.container),
      };
    };

    const goodChild = await createLogged();
    const groupChild = await createLogged();

    // Grant a custom group to `groupChild` inside `app`, then remove ONLY that
    // group's logged policy entry so `groupChild` fails closed while `goodChild`
    // in the same org succeeds and the unprovable group is pruned from evidence.
    const badGroupId = crypto.randomUUID();
    const createGroupRes = await app.request(
      `/organizations/${org1Id}/groups`,
      {
        body: JSON.stringify(
          await createGroupRequest({
            actor: alice,
            groupId: badGroupId,
            includeActorAsAdmin: true,
            name: "IsolatedBadGroup",
          }),
        ),
        headers: transparencyAuthHeaders(alice.token, undefined, true),
        method: "POST",
      },
    );
    expect(createGroupRes.status).toBe(200);
    const groupPolicy = await loadVerifiedPrincipalPolicy(
      db,
      "group",
      badGroupId,
    );
    const granted = await signGroupSuccessor({
      actor: alice,
      current: groupPolicy,
      grants: [{ accessLevel: "read", containerId: groupChild.containerId }],
    });
    const prevPath = [root.bundle, groupChild.bundle];
    await submitSuccessor({
      actor: alice,
      containerMutation: await buildManagedGroupGrantMutation({
        accessLevel: "read",
        actor: alice,
        container: {
          bundle: groupChild.bundle,
          kekState: groupChild.kek,
          plaintextKek: new Uint8Array(32).fill(7),
        },
        parentKekState: root.kekState,
        policy: granted.policy,
        previousContainerPath: prevPath,
        principalPolicies: await loadPrincipalPoliciesForContainerPaths([
          prevPath,
        ]),
      }),
      groupId: badGroupId,
      organizationId: org1Id,
      request: (path, init) => app.request(path, init),
      successor: granted,
    });
    await deleteLoggedObjectKey(
      provisioned.logId,
      `principal:group:${org1Id}:${badGroupId}`,
    );

    // Create org 2 outside the active log so its org policy is unprovable.
    const org2Body = await createOrganizationRequestBody(alice);
    const org2Res = await noLogApp.request("/organizations", {
      body: JSON.stringify(org2Body),
      headers: transparencyAuthHeaders(alice.token, undefined, true),
      method: "POST",
    });
    expect(org2Res.status).toBe(200);
    const org2Json = await org2Res.json();
    invariant(typeof org2Json.rootContainerId === "string", "expected root");

    const batchRes = await app.request("/containers/writer-projections/query", {
      body: JSON.stringify({
        containerIds: [
          goodChild.containerId,
          groupChild.containerId,
          org2Json.rootContainerId,
        ],
      }),
      headers: transparencyAuthHeaders(alice.token, undefined, true),
      method: "POST",
    });
    expect(batchRes.status, await batchRes.clone().text()).toBe(200);
    const batchWire = await batchRes.json();
    expect(isQueryContainerWriterProjectionsWireResponse(batchWire)).toBe(true);
    expect(
      "projection" in
        batchWire.results.find(
          (e: { containerId: string }) =>
            e.containerId === goodChild.containerId,
        ),
    ).toBe(true);
    expect(
      batchWire.results.find(
        (e: { containerId: string }) =>
          e.containerId === groupChild.containerId,
      ).failure?.status,
    ).toBe(409);
    expect(
      batchWire.results.find(
        (e: { containerId: string }) =>
          e.containerId === org2Json.rootContainerId,
      ).failure?.status,
    ).toBe(409);
    expect(
      batchWire.policyEvidenceByOrganization[org2Body.organizationId],
    ).toBeUndefined();
    expect(
      batchWire.policyEvidenceByOrganization[org1Id].groups.some(
        (g: { head: { principalId: string } }) =>
          g.head.principalId === badGroupId,
      ),
    ).toBe(false);
    await verifyProofEnvelopeInRust({
      envelope: batchWire.transparencyProof,
      minInclusions: 4,
      provisioned,
      witness,
    });
  });
});
