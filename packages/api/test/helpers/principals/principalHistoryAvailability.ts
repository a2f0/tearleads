import { expect } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import {
  principalHistoryIndexNodes,
  principalHistoryProgress,
  principalMemberEnvelopes,
  principalMembershipProjection,
  principalStates,
} from "@tearleads/api-shared/schema";
import { clearPrincipalPolicySignatureCaches } from "@tearleads/crypto/principal-policy-test-fixtures";
import { bytesToBase64 } from "@tearleads/encoding";
import { createTestUser } from "@tearleads/test-utils";
import { commitOrganizationGroupPolicyOperation } from "@tearleads/validators/operation";
import { PrincipalPolicyBundleResponseSchema } from "@tearleads/validators/response";
import { and, count, desc, eq } from "drizzle-orm";
import { parseOrganizationAuthorityDescriptor } from "../../../src/workflows/organizations/organizationAuthorityDescriptor";
import { clearProjectionDirectoryBindingsCache } from "../../../src/workflows/principals/projection/projectionDirectoryBindings";
import {
  createPureApiDocument,
  syncPureApiDocument,
} from "../documents/pureApiDocumentOps";
import {
  asVerifiedContainerManifest,
  bootstrapRoot,
} from "../keyingWriterProjectionKit";
import {
  getPolicy,
  registerAndAuthenticateUsers,
} from "../principalPolicyReadFixtures";
import { followPreparedProjectionResponse } from "../projectionRouteHistory";
import { recoverRegisteredRootKek } from "../registeredRootKek";
import { decodeServedDocumentProjectionItem } from "../servedWriterProjection";
import { clearAccessManifestVerificationMarkers } from "../verificationMarkers";
import { seedLongPrincipalHistory } from "./longPrincipalHistory";
import {
  requirePrincipalHistoryProbeDatabase,
  startPrincipalHistoryProbe,
} from "./principalHistoryProbeProcess";
import { clearStoredPolicySnapshotCache } from "./principalSnapshotVerificationCache";
import { fetchProjectionPolicyHistoryPages } from "./projectionPolicyHistoryPages";
import {
  grantRootThroughRotatedReadGroup,
  rotateRootGroupMembership,
} from "./rotatedReadGroupGrant";

// Both chains really contain every version from genesis; no forged high head
// or shortened prefix can stand in for the cold recovery availability claim.
/** What the probe's API serves its user of the document, once it is prepared. */
async function probeDocument(
  probe: { readonly token: string; readonly url: URL },
  documentId: string,
) {
  const response = await followPreparedProjectionResponse(() =>
    fetch(new URL("/documents/writer-projections/query", probe.url), {
      body: JSON.stringify({ documentIds: [documentId] }),
      headers: {
        Authorization: `Bearer ${probe.token}`,
        "Content-Type": "application/json",
      },
      method: "POST",
    }),
  );
  expect(response.status).toBe(200);
  return decodeServedDocumentProjectionItem(await response.json());
}

export async function assertPrincipalHistoryAvailability(
  throughVersion: number,
  onProgress: (stage: string) => void = () => {},
): Promise<void> {
  requirePrincipalHistoryProbeDatabase();
  const owner = createTestUser();
  const removed = createTestUser();
  await registerAndAuthenticateUsers(owner, removed);
  const root = await recoverRegisteredRootKek({
    owner,
    root: await bootstrapRoot(owner),
  });
  const organizationId = asVerifiedContainerManifest(root.bundle).state
    .organizationId;
  const document = await createPureApiDocument({
    containerId: root.kekState.containerId,
    owner,
  });
  const initialSync = await syncPureApiDocument({
    documentId: document.documentId,
    writer: owner,
  });
  expect(initialSync.status).toBe(200);
  const granted = await grantRootThroughRotatedReadGroup({
    actor: owner,
    reader: removed,
    root,
  });
  const group = PrincipalPolicyBundleResponseSchema.parse(
    await (await getPolicy(owner, "group", granted.groupId)).json(),
  );
  const groupHead = await seedLongPrincipalHistory({
    actor: owner,
    policy: group,
    throughVersion,
  });
  const organization = PrincipalPolicyBundleResponseSchema.parse(
    await (await getPolicy(owner, "organization", organizationId)).json(),
  );
  const directory = parseOrganizationAuthorityDescriptor(
    organization.currentPayload.ciphertext,
  );
  if (!directory) throw new Error("Expected organization directory");
  const groupHeads = directory.groupHeads.map((head) =>
    head.principalId === granted.groupId
      ? {
          ...head,
          version: groupHead.version,
          stateHash: groupHead.stateHash,
        }
      : head,
  );
  // The group advances first; the subsequent directory history repeatedly
  // cites that same complete group chain. These are valid, unchanged policies.
  await seedLongPrincipalHistory({
    actor: owner,
    policy: organization,
    throughVersion,
    payloadCiphertext: bytesToBase64(
      new TextEncoder().encode(JSON.stringify({ ...directory, groupHeads })),
    ),
  });
  onProgress("seeded");
  const server = await startPrincipalHistoryProbe(owner);
  let requestBytes = 0;
  let preparationResponses = 0;
  const transport = async (path: string, init: RequestInit) => {
    if (typeof init.body !== "string")
      throw new Error("Expected JSON policy commit");
    requestBytes = new TextEncoder().encode(init.body).byteLength;
    expect(requestBytes).toBeLessThan(200_000);
    // Request construction reads stored policy through test helpers. Discard
    // the verification hints that setup warmed before exercising HTTP work.
    // These clears affect only the parent in isolated mode. A new server starts
    // cold, then keeps process caches until the next explicit restart.
    await db.delete(principalHistoryProgress);
    await db.delete(principalHistoryIndexNodes);
    clearPrincipalPolicySignatureCaches();
    clearStoredPolicySnapshotCache();
    clearProjectionDirectoryBindingsCache();
    while (true) {
      const headers = new Headers(init.headers);
      headers.set("Authorization", `Bearer ${server.token}`);
      const response = await fetch(new URL(path, server.url), {
        ...init,
        headers,
        signal: AbortSignal.timeout(15_000),
      });
      if (response.status !== 202) return response;
      expect(
        commitOrganizationGroupPolicyOperation.responses[202].safeParse(
          await response.json(),
        ).success,
      ).toBe(true);
      preparationResponses += 1;
      // This is a test's stuck-progress guard, not a protocol history ceiling.
      expect(preparationResponses).toBeLessThan(throughVersion * 4);
      for (const id of [granted.groupId, organizationId]) {
        const [head] = await db
          .select({ version: principalStates.version })
          .from(principalStates)
          .where(eq(principalStates.principalId, id))
          .orderBy(desc(principalStates.version))
          .limit(1);
        expect(head?.version).toBe(throughVersion);
      }
      if (preparationResponses === 1 && server.restart) {
        // Preserve the exact authored request and database, but lose all
        // process-local verification caches after one durable preparation page.
        const progress = await db
          .select()
          .from(principalHistoryProgress)
          .orderBy(principalHistoryProgress.id);
        expect(progress.length).toBeGreaterThan(0);
        await server.restart();
        expect(
          await db
            .select()
            .from(principalHistoryProgress)
            .orderBy(principalHistoryProgress.id),
        ).toEqual(progress);
        onProgress("server restarted after preparation");
      }
    }
  };
  let rotated: Awaited<ReturnType<typeof rotateRootGroupMembership>>;
  try {
    rotated = await rotateRootGroupMembership({
      actor: owner,
      request: transport,
      groupId: granted.groupId,
      removedMemberUserId: removed.userId,
      root: granted.root,
    });
  } finally {
    await server.stop();
    onProgress(`mutation HTTP metrics ${JSON.stringify(server.metrics)}`);
  }
  expect(server.metrics.deadlineFailures).toBe(0);
  expect(server.metrics.totalDatabaseStatements).toBeGreaterThan(0);
  expect(server.metrics.maximumDatabaseStatementsPerRequest).toBeLessThan(
    1_024,
  );
  expect(server.metrics.maximumResponseBytes).toBeLessThan(200_000);
  expect(requestBytes).toBeGreaterThan(0);
  expect(preparationResponses).toBeGreaterThan(0);
  expect(rotated.plaintextKek).not.toEqual(granted.root.plaintextKek);
  for (const [kind, id] of [
    ["group", granted.groupId],
    ["organization", organizationId],
  ] as const) {
    const scope = and(
      eq(principalStates.principalType, kind),
      eq(principalStates.principalId, id),
    );
    const [head] = await db
      .select()
      .from(principalStates)
      .where(scope)
      .orderBy(desc(principalStates.version))
      .limit(1);
    const [history] = await db
      .select({ count: count() })
      .from(principalStates)
      .where(scope);
    expect(head?.version).toBe(throughVersion + 1);
    expect(history?.count).toBe(throughVersion + 1);
    if (!head) throw new Error("Missing committed principal head");
    if (kind === "group") {
      expect(head.keyEpoch).toBe(group.currentState.keyEpoch + 1);
      for (const table of [
        principalMembershipProjection,
        principalMemberEnvelopes,
      ]) {
        const removedRows = await db
          .select({ userId: table.userId })
          .from(table)
          .where(
            and(
              eq(table.principalType, kind),
              eq(table.principalId, id),
              eq(table.stateHash, head.stateHash),
              eq(table.userId, removed.userId),
            ),
          );
        expect(removedRows).toEqual([]);
      }
    }
  }
  onProgress("revocation committed");

  const deniedServer = await startPrincipalHistoryProbe(removed);
  try {
    const denied = await probeDocument(deniedServer, document.documentId);
    if (!("failure" in denied))
      throw new Error("Revoked reader retained document access");
    expect(denied.failure.status).toBe(403);
  } finally {
    await deniedServer.stop();
    onProgress(
      `revoked reader HTTP metrics ${JSON.stringify(deniedServer.metrics)}`,
    );
  }
  expect(deniedServer.metrics.deadlineFailures).toBe(0);
  // Discard durable verification hints. The recovery helper creates an empty
  // client database and fetches current policy/key material from the server.
  await clearAccessManifestVerificationMarkers();
  clearPrincipalPolicySignatureCaches();
  clearStoredPolicySnapshotCache();
  await db.delete(principalHistoryProgress);
  await db.delete(principalHistoryIndexNodes);
  clearProjectionDirectoryBindingsCache();
  const coldServer = await startPrincipalHistoryProbe(owner);
  try {
    const served = await probeDocument(coldServer, document.documentId);
    if (!("projection" in served))
      throw new Error("Expected document writer projection");
    const { projection } = served;
    let pageCount = 0;
    const sources = [
      ...(projection.policyEvidence.organization
        ? [projection.policyEvidence.organization]
        : []),
      ...projection.policyEvidence.groups,
    ];
    for (const source of sources) {
      const pages = await fetchProjectionPolicyHistoryPages({
        origin: coldServer.url.origin,
        source,
        token: coldServer.token,
      });
      expect(pages.length).toBeGreaterThan(0);
      expect(
        pages.some(
          (page) => page.currentState.stateHash === source.head.stateHash,
        ),
      ).toBe(true);
      pageCount += pages.length;
    }
    expect(pageCount).toBeGreaterThan(0);
    const pullResponse = await fetch(
      new URL(`/documents/${document.documentId}/sync`, coldServer.url),
      {
        body: JSON.stringify({
          contentKeyEpoch: projection.contentKeyBundle.contentKeyEpoch,
          expectedLinkSetManifestHash: projection.documentManifest.manifestHash,
          expectedTargetHash: projection.contentKeyBundle.targetHash,
          localVersionVector: null,
          outgoingUpdates: [],
          supportsPullPagination: true,
        }),
        headers: {
          Authorization: `Bearer ${coldServer.token}`,
          "Content-Type": "application/json",
        },
        method: "POST",
      },
    );
    expect(pullResponse.status).toBe(200);
    const pullBody = (await pullResponse.json()) as {
      readonly updates: readonly { readonly id: string }[];
    };
    expect(pullBody.updates.map((u) => u.id)).toContain(initialSync.updateId);
    onProgress("cold recovery complete");
  } finally {
    await coldServer.stop();
    onProgress(`cold HTTP metrics ${JSON.stringify(coldServer.metrics)}`);
  }
  expect(coldServer.metrics.deadlineFailures).toBe(0);
  expect(coldServer.metrics.totalDatabaseStatements).toBeGreaterThan(0);
  expect(coldServer.metrics.maximumDatabaseStatementsPerRequest).toBeLessThan(
    1_024,
  );
  expect(coldServer.metrics.maximumResponseBytes).toBeLessThan(400_000);
}
