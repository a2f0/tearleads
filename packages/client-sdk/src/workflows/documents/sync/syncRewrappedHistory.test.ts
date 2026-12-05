import { expect, test } from "bun:test";
import { base64ToBytes } from "@tearleads/encoding";
import { createTestExecSql } from "@tearleads/test-utils";
import { sealContentKeyBundle } from "../../../../test/helpers/data/contentKeyBundleSealing";
import {
  createPendingUpdateRecord,
  createSyncResponse,
  writerKeyResolver,
} from "../../../../test/helpers/data/documentFixtures";
import { createMaterializedSyncFixture } from "../../../../test/helpers/workflows/materializedSyncFixture";
import { wrapDocumentContentKeyForCreate } from "../../../data/documents/shared/projection";
import { emptyDocumentSyncImportVerdicts } from "../../../data/documents/shared/sync/documentUpdateVerdict";
import { buildMaterializedDocumentSyncPlan } from "../syncPlan/syncPlanMaterial";
import { syncRemoteDocumentResultFromResponse } from "./syncResponseResult";

for (const historyVerification of [undefined, true] as const) {
  for (const wrongKey of [false, true]) {
    test(`historical rewrap requires the correct content key (${historyVerification ? "verification" : "ordinary"} pull, wrong key: ${wrongKey})`, async () => {
      const { close, execSql } = await createTestExecSql("rewrapped-history");
      try {
        const fixture = await createMaterializedSyncFixture();
        const pendingUpdate = createPendingUpdateRecord();
        const historicalPlan = await buildMaterializedDocumentSyncPlan({
          author: fixture.author,
          execSql,
          localVersionVector: null,
          pendingUpdates: [pendingUpdate],
          resolveProjectionUserKey: fixture.resolveProjectionUserKey,
          targetSecretKey: fixture.secretKey,
          writerProjection: fixture.writerProjection,
        });
        const historicalResponse = await createSyncResponse(
          historicalPlan.plan,
        );
        const currentBundle = await sealContentKeyBundle({
          author: fixture.author,
          bundle: fixture.writerProjection.contentKeyBundle,
          contentKey: fixture.contentKey,
          contentKeyEpoch: 2,
          projection: fixture.projection,
          secretKey: fixture.secretKey,
        });
        const writerProjection = {
          ...fixture.writerProjection,
          contentKeyBundle: currentBundle,
        };
        const materializedPlan = await buildMaterializedDocumentSyncPlan({
          author: fixture.author,
          execSql,
          historyVerification,
          localVersionVector: null,
          pendingUpdates: [],
          resolveProjectionUserKey: fixture.resolveProjectionUserKey,
          targetSecretKey: fixture.secretKey,
          writerProjection,
        });
        const response = await createSyncResponse(materializedPlan.plan, {
          contentKeyBundles: [
            {
              ...historicalPlan.plan.sourceContentKeyBundle,
              linkSetManifestHash: "refreshed-link-set-metadata",
              targets: wrongKey
                ? await wrapDocumentContentKeyForCreate({
                    contentKey: new Uint8Array(32).fill(7),
                    contentKeyEpoch:
                      historicalPlan.plan.sourceContentKeyBundle
                        .contentKeyEpoch,
                    documentId: fixture.writerProjection.documentId,
                    execSql,
                    projection: fixture.projection,
                    resolveProjectionUserKey: fixture.resolveProjectionUserKey,
                    secretKey: fixture.secretKey,
                  })
                : historicalPlan.plan.sourceContentKeyBundle.targets,
            },
          ],
          updates: historicalResponse.updates,
        });
        let authenticated = false;
        const result = syncRemoteDocumentResultFromResponse({
          execSql,
          materializedPlan,
          recoveryPendingUpdatesById: new Map(),
          resolveProjectionUserKey: fixture.resolveProjectionUserKey,
          resolveWriterPublicKey: writerKeyResolver(fixture),
          response,
          targetSecretKey: fixture.secretKey,
          validateIncomingUpdates: ({ decryptedUpdates }) => {
            expect(decryptedUpdates).toHaveLength(1);
            expect(decryptedUpdates[0]?.updateData).toEqual(
              base64ToBytes(pendingUpdate.updateData),
            );
            authenticated = true;
            return emptyDocumentSyncImportVerdicts();
          },
          writerProjection,
        });
        if (wrongKey) {
          // The rewrap opens to a key the epoch never committed to: the
          // reader refuses it at unwrap, before any update could be judged
          // under it, so the failure is availability and voids nothing.
          await expect(result).rejects.toMatchObject({ stage: "content_key" });
          expect(authenticated).toBe(false);
        } else {
          await result;
          expect(authenticated).toBe(true);
        }
      } finally {
        close();
      }
    });
  }
}
