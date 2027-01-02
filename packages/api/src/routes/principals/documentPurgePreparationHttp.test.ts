import { expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import {
  accessEvents,
  documents,
  principalHistoryIndexNodes,
  principalHistoryProgress,
} from "@tearleads/api-shared/schema";
import { clearPrincipalPolicySignatureCaches } from "@tearleads/crypto/principal-policy-test-fixtures";
import {
  getDocumentPurgeProofOperation,
  purgeDocumentOperation,
} from "@tearleads/validators/operation";
import { and, eq } from "drizzle-orm";
import { startPrincipalHistoryHttpProbe } from "../../../test/helpers/principals/principalHistoryHttpProbe";
import { createLongPurgeHistoryFixture } from "../../../test/helpers/principals/principalPurgeHistory";
import { followPreparedProjectionResponse } from "../../../test/helpers/projectionRouteHistory";
import { clearAccessManifestVerificationMarkers } from "../../../test/helpers/verificationMarkers";
import { clearProjectionDirectoryBindingsCache } from "../../workflows/principals/projection/projectionDirectoryBindings";

async function discardVerificationHints() {
  await db.delete(principalHistoryProgress);
  await db.delete(principalHistoryIndexNodes);
  clearPrincipalPolicySignatureCaches();
  clearProjectionDirectoryBindingsCache();
  await clearAccessManifestVerificationMarkers();
}

async function expectNotPurged(documentId: string) {
  expect(
    await db
      .select({ id: documents.id })
      .from(documents)
      .where(eq(documents.id, documentId)),
  ).toHaveLength(1);
  expect(
    await db
      .select({ id: accessEvents.id })
      .from(accessEvents)
      .where(
        and(
          eq(accessEvents.objectId, documentId),
          eq(accessEvents.eventType, "document.purge"),
        ),
      ),
  ).toHaveLength(0);
}

for (const versions of [64, 128]) {
  test(`a cold purge and its proof are prepared in steps at ${versions} versions`, async () => {
    const { documentId, owner, request } =
      await createLongPurgeHistoryFixture(versions);
    const server = startPrincipalHistoryHttpProbe();
    /** Repeats the same request while the API prepares, and gives its statuses. */
    const send = async (init: RequestInit) => {
      const statuses: number[] = [];
      const response = await followPreparedProjectionResponse(async () => {
        const answer = await fetch(
          new URL(`/documents/${documentId}/purge`, server.url),
          {
            ...init,
            headers: {
              Authorization: `Bearer ${owner.token}`,
              "Content-Type": "application/json",
            },
          },
        );
        statuses.push(answer.status);
        if (answer.status === 202 && init.method === "POST")
          await expectNotPurged(documentId);
        return answer;
      });
      return { body: await response.json(), statuses };
    };
    try {
      await discardVerificationHints();
      const written = await send({ body: request, method: "POST" });
      expect(written.statuses).toContain(202);
      expect(written.statuses.at(-1)).toBe(200);
      const purged = purgeDocumentOperation.responses[200].parse(written.body);
      expect(purged.documentId).toBe(documentId);

      await discardVerificationHints();
      const read = await send({ method: "GET" });
      expect(read.statuses).toContain(202);
      expect(read.statuses.at(-1)).toBe(200);
      const proof = getDocumentPurgeProofOperation.responses[200].parse(
        read.body,
      );
      expect(proof.purgeEvent.eventHash).toBe(purged.purgeEvent.eventHash);
      expect(server.metrics.deadlineFailures).toBe(0);
      expect(server.metrics.maximumResponseBytes).toBeLessThan(90_000);
      expect(server.metrics.maximumDatabaseStatementsPerRequest).toBeLessThan(
        512,
      );
    } finally {
      await server.stop();
    }
  }, 30_000);
}
