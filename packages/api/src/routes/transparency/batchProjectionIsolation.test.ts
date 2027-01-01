import { describe, expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import {
  documentContentKeyEpochs,
  documentContentKeyTargets,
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
  asVerifiedContainerManifest,
  bootstrapRoot,
} from "../../../test/helpers/keyingWriterProjectionKit";
import {
  createUnwitnessedTransparencyRouteApp,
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
import {
  buildChildWithMetadataBody,
  createChildContainerWithMetadata,
  deleteLoggedObjectKey,
  grantReadGroupToContainer,
  postTransparencyJson,
} from "./transparencyRoute.testFixtures";

describe("Gate 3 Slice 6a batch projection quarantine and policy isolation", () => {
  test("isolates unlogged items as per-item 409, isolates metadataDocumentFailure, and preserves 503 on unwitnessed logs", async () => {
    const { app, provisioned, witness } =
      await createWitnessedTransparencyRouteApp("s6a-batch-iso", 0x91);
    const alice = await registerActorInTransparencyLog(app);
    const root = await bootstrapRoot(alice);
    const noLogApp = createRouteApp({
      runtime: { ...getDefaultApiServiceRuntime(), transparencyLogId: null },
    });

    const createChildOn = (targetApp: ReturnType<typeof createRouteApp>) =>
      createChildContainerWithMetadata({
        actor: alice,
        postJson: (path, body) =>
          postTransparencyJson(targetApp, alice.token, path, body),
        root,
      });

    const healthy = await createChildOn(app);
    const unlogged = await createChildOn(noLogApp);

    // 1. Mixed container batch returns 200 with healthy proved and unlogged 409.
    const containerWire = await postTransparencyJson(
      app,
      alice.token,
      "/containers/writer-projections/query",
      {
        containerIds: [healthy.containerId, unlogged.containerId],
        includeMetadataDocument: true,
      },
    );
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
    const docWire = await postTransparencyJson(
      app,
      alice.token,
      "/documents/writer-projections/query",
      {
        documentIds: [healthy.metadataDocumentId, unlogged.metadataDocumentId],
      },
    );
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
    const metaWire = await postTransparencyJson(
      app,
      alice.token,
      "/containers/writer-projections/query",
      {
        containerIds: [metaBroken.containerId],
        includeMetadataDocument: true,
      },
    );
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
    const { app: unwitApp } = await createUnwitnessedTransparencyRouteApp(
      "s6a-batch-503",
      0x95,
    );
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

    const purged = await createChildContainerWithMetadata({
      actor: alice,
      postJson: (path, body) =>
        postTransparencyJson(app, alice.token, path, body),
      root,
    });
    const purgedDocId = purged.metadataDocumentId;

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

    const createLogged = () =>
      createChildContainerWithMetadata({
        actor: alice,
        postJson: (path, body) =>
          postTransparencyJson(app, alice.token, path, body),
        root,
      });

    const goodChild = await createLogged();
    const groupChild = await createLogged();

    // Grant a custom group to `groupChild` inside `app`, then remove ONLY that
    // group's logged policy entry so `groupChild` fails closed while `goodChild`
    // in the same org succeeds and the unprovable group is pruned from evidence.
    const { groupId: badGroupId } = await grantReadGroupToContainer({
      actor: alice,
      app,
      container: groupChild,
      groupName: "IsolatedBadGroup",
      organizationId: org1Id,
      parentKekState: root.kekState,
      plaintextKekFill: 7,
      previousContainerPath: [root.bundle, groupChild.bundle],
    });
    await deleteLoggedObjectKey(
      provisioned.logId,
      `principal:group:${org1Id}:${badGroupId}`,
    );

    // Create org 2 outside the active log so its org policy is unprovable.
    const org2Body = await createOrganizationRequestBody(alice);
    const org2Json = await postTransparencyJson(
      noLogApp,
      alice.token,
      "/organizations",
      org2Body,
    );
    invariant(typeof org2Json.rootContainerId === "string", "expected root");

    const batchWire = await postTransparencyJson(
      app,
      alice.token,
      "/containers/writer-projections/query",
      {
        containerIds: [
          goodChild.containerId,
          groupChild.containerId,
          org2Json.rootContainerId,
        ],
      },
    );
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
