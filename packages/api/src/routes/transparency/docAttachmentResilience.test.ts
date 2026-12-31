import { describe, expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import { accessManifests } from "@tearleads/api-shared/schema";
import {
  computeKeyingDomainHash,
  readKeyingCanonicalJson,
} from "@tearleads/crypto";
import { createTestUser } from "@tearleads/test-utils";
import {
  DOCUMENT_SYNC_ERROR_CODES,
  isBlobAttachmentBindResponse,
  isDocumentSyncErrorResponse,
} from "@tearleads/validators/response";
import invariant from "invariant";
import {
  buildBind,
  buildDetach,
} from "../../../test/helpers/blobs/blobAttachmentKit";
import { stageBlobEnvelopeFixture } from "../../../test/helpers/blobs/stagedBlobEnvelope";
import { withDocumentMutationArtifacts } from "../../../test/helpers/documents/documentAcknowledgementFixture";
import {
  buildDocumentLinkRequest,
  buildDocumentUnlinkRequest,
  commitDocumentLinkSet,
} from "../../../test/helpers/documents/documentLinkMutation";
import { buildDocumentPurgeRequest } from "../../../test/helpers/documents/documentPurge";
import { createSignedDocumentSyncRequest } from "../../../test/helpers/documentUpdateRequests";
import { createChildContainer } from "../../../test/helpers/keyingWriterProjectionChild";
import {
  asVerifiedContainerManifest,
  bootstrapRoot,
  createDocument,
  createDocumentRequest,
} from "../../../test/helpers/keyingWriterProjectionKit";
import { registerAndAuthenticate } from "../../../test/helpers/registerUser";
import { createServiceTestRuntime } from "../../../test/helpers/serviceRuntime";
import {
  createWitnessedTransparencyRouteApp,
  registerActorInTransparencyLog,
  transparencyAuthHeaders,
  verifyProofEnvelopeInRust,
} from "../../../test/helpers/transparencyProofFixtures";
import type { PublishedRealtimeEvent } from "../../realtime/publishedRealtimeEvents";
import { createRouteApp } from "../../routeApp";
import { getDefaultApiServiceRuntime } from "../../services/runtime";
import { resolveDocumentPurgeWithTransparencyProof } from "../../services/transparency/documentProofAttachment";
import { prepareCanonicalTransparencyLeaf } from "../../workflows/transparency/leafValidate";
import { enqueuePendingTransparencyLeaves } from "../../workflows/transparency/pendingQueue";
import { MAX_ENVELOPE_REQUIRED_LEAVES } from "../../workflows/transparency/proofEnvelope";
import {
  digestTag,
  witnessCurrentFrontierForTest,
} from "../../workflows/transparency/sequencerWitness.testFixtures";

describe("Gate 3 Slice 6b resilience, coded sync 409, and overflow priority", () => {
  test("post-commit proof failure still runs realtime publishes and returns 503 (never 409) across document and attachment mutations, while read-only sync emits coded 409", async () => {
    const { provisioned } = await createWitnessedTransparencyRouteApp(
      "s6b-resilience",
      0xc1,
    );
    const published: PublishedRealtimeEvent[] = [];
    const runtime = {
      ...createServiceTestRuntime(),
      eventPublisher: {
        publish: async (event: PublishedRealtimeEvent) => {
          published.push(event);
        },
      },
      transparencyLogId: provisioned.logId,
      transparencySigningKeys: new Map(),
    };
    const noKeyApp = createRouteApp({ runtime });

    const alice = createTestUser();
    await registerAndAuthenticate(alice);
    const root = await bootstrapRoot(alice);
    const child = await createChildContainer({ parent: root, signer: alice });

    const expect503WithPublish = async (
      path: string,
      body: unknown,
      expectPublished: boolean,
    ) => {
      const before = published.length;
      const res = await noKeyApp.request(path, {
        body: JSON.stringify(body),
        headers: transparencyAuthHeaders(alice.token, undefined, true),
        method: "POST",
      });
      expect(res.status, `${path}: ${await res.clone().text()}`).toBe(503);
      if (expectPublished) {
        expect(published.length).toBeGreaterThan(before);
      }
    };

    // 1. POST /documents -> 503 after commit
    const docReq = await createDocumentRequest({ owner: alice, root });
    await expect503WithPublish("/documents", docReq, false);

    const doc = await createDocument({ owner: alice, root });

    // 2. POST /documents/:id/link -> publishes event, then returns 503
    const linkReq = await buildDocumentLinkRequest({
      child,
      createdDocument: doc,
      owner: alice,
      root,
    });
    await expect503WithPublish(`/documents/${doc.id}/link`, linkReq, true);

    // 3. POST /documents/:id/sync: content write enqueues document_content_head,
    //    so post-commit proof failure publishes realtime events and returns 503
    //    (never 409), then link+unlink outside log produces an unlogged
    //    historical epoch-1 DEK so read-only sync emits coded 409
    //    `document_sync_conflict`.
    const docSync = await createDocument({ owner: alice, root });
    const syncWrite = await createSignedDocumentSyncRequest({
      created: docSync,
      owner: alice,
      root,
    });
    await expect503WithPublish(
      `/documents/${docSync.id}/sync`,
      syncWrite.request,
      true,
    );
    const linkSyncReq = await buildDocumentLinkRequest({
      child,
      createdDocument: docSync,
      owner: alice,
      root,
    });
    const linkedSync = withDocumentMutationArtifacts(
      linkSyncReq,
      await commitDocumentLinkSet({
        documentId: docSync.id,
        operation: "link",
        owner: alice,
        request: linkSyncReq,
      }),
    );
    const unlinkSyncReq = await buildDocumentUnlinkRequest({
      child,
      linkedDocument: linkedSync,
      owner: alice,
      root,
    });
    const unlinkedSync = withDocumentMutationArtifacts(
      unlinkSyncReq,
      await commitDocumentLinkSet({
        documentId: docSync.id,
        operation: "unlink",
        owner: alice,
        request: unlinkSyncReq,
      }),
    );
    const withKeyApp = createRouteApp({
      runtime: {
        ...runtime,
        transparencySigningKeys: new Map([
          [provisioned.logId, provisioned.signingKey],
        ]),
      },
    });
    const readOnlySync409 = await withKeyApp.request(
      `/documents/${docSync.id}/sync`,
      {
        body: JSON.stringify({
          contentKeyEpoch: unlinkedSync.contentKeyEpoch,
          expectedLinkSetManifestHash: unlinkedSync.manifestHash,
          expectedTargetHash: unlinkedSync.targetHash,
          localVersionVector: null,
          outgoingUpdates: [],
          supportsPullPagination: true,
        }),
        headers: transparencyAuthHeaders(alice.token, undefined, true),
        method: "POST",
      },
    );
    expect(readOnlySync409.status).toBe(409);
    const sync409Body = await readOnlySync409.json();
    expect(isDocumentSyncErrorResponse(sync409Body)).toBe(true);
    expect(sync409Body.code).toBe(DOCUMENT_SYNC_ERROR_CODES.conflict);

    // 4. Attachment bind & detach -> publish events, then return 503.
    const docAtt = await createDocument({ owner: alice, root });
    const blobId = crypto.randomUUID();
    const staged = await stageBlobEnvelopeFixture(runtime, {
      blobId,
      owner: alice,
    });
    const bind = await buildBind({
      blobId,
      document: docAtt,
      owner: alice,
      root,
      slotId: "resilience-slot",
      stagedBlob: { sha256: staged.sha256, stageId: staged.stageId },
    });
    await expect503WithPublish(
      `/blobs/${blobId}/attachment-bindings`,
      bind.request,
      true,
    );
    const detachReq = await buildDetach({
      binding: bind.binding,
      document: docAtt,
      owner: alice,
      root,
    });
    await expect503WithPublish(
      `/blobs/${blobId}/attachment-bindings/${bind.binding.bindingId}/detach`,
      detachReq,
      true,
    );

    // 5. POST /documents/:id/purge -> publishes purge event, then returns 503.
    const purgeReq = await buildDocumentPurgeRequest({
      documentId: docAtt.id,
      documentManifestHash: docAtt.manifestHash,
      owner: alice,
      root,
    });
    await expect503WithPublish(`/documents/${docAtt.id}/purge`, purgeReq, true);
  });

  test("resolveDocumentPurgeWithTransparencyProof prioritizes purge_proof and primary manifests over >1,024 overflow history manifests", async () => {
    const { app, provisioned, witness } =
      await createWitnessedTransparencyRouteApp("s6b-purge-ovf", 0xcd);
    const alice = await registerActorInTransparencyLog(app);
    const root = await bootstrapRoot(alice);
    const orgId = asVerifiedContainerManifest(root.bundle).state.organizationId;

    const docReq = await createDocumentRequest({ owner: alice, root });
    const createRes = await app.request("/documents", {
      body: JSON.stringify(docReq),
      headers: transparencyAuthHeaders(alice.token, undefined, true),
      method: "POST",
    });
    expect(createRes.status).toBe(200);
    const doc = withDocumentMutationArtifacts(docReq, await createRes.json());
    const purgeReq = await buildDocumentPurgeRequest({
      documentId: doc.id,
      documentManifestHash: doc.manifestHash,
      owner: alice,
      root,
    });
    const purgeRes = await app.request(`/documents/${doc.id}/purge`, {
      body: JSON.stringify(purgeReq),
      headers: transparencyAuthHeaders(alice.token, undefined, true),
      method: "POST",
    });
    expect(purgeRes.status).toBe(200);
    const purged = await purgeRes.json();

    const overflowCount = MAX_ENVELOPE_REQUIRED_LEAVES + 4;
    const extraManifests = Array.from(
      { length: overflowCount },
      (_, index) => ({
        epoch: 1,
        eventHash: digestTag(`s6b-ovf-ev-${doc.id}-${index}`),
        grantRoot: "a".repeat(64),
        keyTargetHash: "b".repeat(64),
        manifestHash: digestTag(`s6b-ovf-mf-${doc.id}-${index}`),
        objectId: crypto.randomUUID(),
        objectKind: "container" as const,
        organizationId: orgId,
        previousManifestHash: null,
        referencedPrincipalHeads: [],
        referencedUserDeviceHeads: [],
        state: {},
        structuralHash: "c".repeat(64),
        version: 1,
      }),
    );
    await db.insert(accessManifests).values(extraManifests);
    await enqueuePendingTransparencyLeaves(db, {
      leaves: extraManifests.map((row) => ({
        epoch: 1,
        leafKind: "access_manifest_head" as const,
        manifestHash: row.manifestHash,
        objectId: row.objectId,
        objectKind: "container" as const,
        organizationId: orgId,
        prevHash: null,
      })),
      logId: provisioned.logId,
    });

    const runtime = {
      ...getDefaultApiServiceRuntime(),
      transparencyLogId: provisioned.logId,
      transparencySigningKeys: new Map([
        [provisioned.logId, provisioned.signingKey],
      ]),
    };
    const { transparencyProof: envelope } =
      await resolveDocumentPurgeWithTransparencyProof(runtime, {
        ...purged,
        documentContainerManifestHistory: extraManifests.map((row) => ({
          ...purged.documentManifest,
          manifestHash: row.manifestHash,
        })),
      });
    await witnessCurrentFrontierForTest(
      provisioned,
      witness,
      new Date("2026-12-29T15:00:00.000Z"),
    );
    const bundle = await verifyProofEnvelopeInRust({
      envelope,
      minInclusions: MAX_ENVELOPE_REQUIRED_LEAVES,
      provisioned,
      witness,
    });
    expect(bundle.inclusions).toHaveLength(MAX_ENVELOPE_REQUIRED_LEAVES);
    const expectedPurgeHash = (
      await prepareCanonicalTransparencyLeaf({
        eventHash: purged.purgeEvent.eventHash,
        leafKind: "purge_proof",
        objectId: doc.id,
        objectKind: "document",
        organizationId: orgId,
        prevHash: doc.manifestHash,
        sourceContainerId: null,
      })
    ).leafHash;
    const expectedDocManifestHash = (
      await prepareCanonicalTransparencyLeaf({
        epoch: 1,
        leafKind: "access_manifest_head",
        manifestHash: doc.manifestHash,
        objectId: doc.id,
        objectKind: "document",
        organizationId: orgId,
        prevHash: null,
      })
    ).leafHash;
    const included = new Set(bundle.inclusions.map((i) => i.leafHash));
    expect(included.has(expectedPurgeHash)).toBe(true);
    expect(included.has(expectedDocManifestHash)).toBe(true);
    invariant(envelope, "expected overflow envelope");
  });

  test("attachment bind carrying an already-persisted documentSync.contentKeyBundle still proves the DEK leaf", async () => {
    const { app, provisioned, witness } =
      await createWitnessedTransparencyRouteApp("s6b-bind-dek-retry", 0xcf);
    const alice = await registerActorInTransparencyLog(app);
    const root = await bootstrapRoot(alice);
    const docReq = await createDocumentRequest({ owner: alice, root });
    const createRes = await app.request("/documents", {
      body: JSON.stringify(docReq),
      headers: transparencyAuthHeaders(alice.token, undefined, true),
      method: "POST",
    });
    expect(createRes.status).toBe(200);
    const doc = withDocumentMutationArtifacts(docReq, await createRes.json());
    const sync = await createSignedDocumentSyncRequest({
      created: doc,
      includeContentKeyBundle: true,
      owner: alice,
      root,
    });
    const firstUpdate = sync.request.outgoingUpdates[0];
    invariant(firstUpdate, "expected signed initial document update");
    const blobId = crypto.randomUUID();
    const baseRuntime = createServiceTestRuntime();
    const staged = await stageBlobEnvelopeFixture(baseRuntime, {
      blobId,
      owner: alice,
    });
    const bind = await buildBind({
      blobId,
      document: doc,
      owner: alice,
      root,
      slotId: "retry-dek-slot",
      stagedBlob: { sha256: staged.sha256, stageId: staged.stageId },
    });
    const reqWithCarriedDek = {
      ...bind.request,
      documentSync: {
        ...sync.request,
        localVersionVector: firstUpdate.partialEndVersionVector,
      },
    };
    const withKeyApp = createRouteApp({
      runtime: {
        ...baseRuntime,
        transparencyLogId: provisioned.logId,
        transparencySigningKeys: new Map([
          [provisioned.logId, provisioned.signingKey],
        ]),
      },
    });
    const bindRes = await withKeyApp.request(
      `/blobs/${blobId}/attachment-bindings`,
      {
        body: JSON.stringify(reqWithCarriedDek),
        headers: transparencyAuthHeaders(alice.token, undefined, true),
        method: "POST",
      },
    );
    expect(bindRes.status, await bindRes.clone().text()).toBe(200);
    const bindBody = await bindRes.json();
    expect(isBlobAttachmentBindResponse(bindBody)).toBe(true);
    const contentHead =
      bindBody.documentSync?.acceptedOutgoingContentHeads?.[firstUpdate.id];
    expect(contentHead).toBeDefined();
    expect(contentHead?.prevHash).toBeNull();
    expect(contentHead?.sequence).toBeGreaterThan(0);
    const writeHeaderHash = await computeKeyingDomainHash(
      "tearleads.keying.write-header",
      readKeyingCanonicalJson(firstUpdate.writeHeader, "writeHeader"),
    );
    const orgId = asVerifiedContainerManifest(root.bundle).state.organizationId;
    const expectedContentHeadLeaf = await prepareCanonicalTransparencyLeaf({
      committedVersionVectorHash: contentHead?.committedVersionVectorHash ?? "",
      documentId: doc.id,
      leafKind: "document_content_head",
      organizationId: orgId,
      prevHash: null,
      sequence: contentHead?.sequence ?? 1,
      writeHeaderHash,
    });
    const bundle = await verifyProofEnvelopeInRust({
      envelope: bindBody.transparencyProof,
      minInclusions: 3,
      provisioned,
      witness,
    });
    const leafKinds = bundle.inclusions.map((inc) => {
      const parsed = JSON.parse(inc.canonicalLeafJson ?? "{}") as {
        readonly leafKind?: string;
      };
      return parsed.leafKind;
    });
    expect(leafKinds).toContain("attachment_binding_event");
    expect(leafKinds).toContain("document_content_key_bundle");
    expect(leafKinds).toContain("document_content_head");
    expect(bundle.inclusions.map((i) => i.leafHash)).toContain(
      expectedContentHeadLeaf.leafHash,
    );
  });
});
