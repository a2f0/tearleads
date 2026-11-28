import { expect, test } from "bun:test";
import {
  computeContainerKekMaterialId,
  deriveContainerKekWrappingPublicKey,
} from "@tearleads/crypto";
import { bytesToBase64 } from "@tearleads/encoding";
import { exportAllUpdates } from "@tearleads/loro";
import { toServedAccessManifestBundle } from "@tearleads/validators/util";
import {
  createAuthor,
  createContainerManifestFixture,
} from "../../../../test/helpers/data/containerFixtures";
import { withTestExecSql } from "../../../../test/helpers/data/withTestExecSql";
import { createContainerContentsTestRuntime } from "../../../../test/helpers/workflows/containerContentsTestRuntime";
import {
  verifiedManifestBundleRows,
  writeVerifiedManifestBundlesInTransaction,
} from "../../../data/persistence/verifiedManifestBundlePersistence";
import { createDomainScope } from "../../../data/shared/domainScope";
import { verifiedManifestBundleTables } from "../../../data/sqlite/schema/verifiedManifestBundleSchema";
import { getClientSQLitePersistenceRuntime } from "../../../data/sqlite/sqlitePersistenceRuntime";
import { ensureSqlTables } from "../../../data/sqlite/sqlSchema";
import { defaultContainerContentsPersistence } from "../../../workflows/container-contents/containerPersistence";
import { loadLocalContainerStates } from "../../../workflows/container-contents/localState";
import { createContainerMetadataDocument } from "../../../workflows/container-contents/metadata/containerMetadataDocument";
import { createContainerContentsStoreState } from "../state";
import { findRootContainerState } from "./systemContainerLookup";

async function createRootManifestBundle(input: {
  readonly containerId: string;
  readonly organizationId: string;
  readonly userId: string;
}) {
  const keyMaterial = crypto.getRandomValues(new Uint8Array(32));
  const containerKeyEpochId = await computeContainerKekMaterialId({
    containerId: input.containerId,
    keyEpoch: 1,
    keyMaterial,
  });
  const { author, signingPublicKey } = await createAuthor({
    organizationId: input.organizationId,
    userId: input.userId,
  });
  const metadataDocumentId = `${input.containerId}-metadata`;
  const verified = await createContainerManifestFixture({
    author,
    containerId: input.containerId,
    containerKeyEpochId,
    containerKeyPublicKey: await deriveContainerKekWrappingPublicKey({
      containerId: input.containerId,
      keyMaterial,
    }),
    directGrants: [
      {
        accessLevel: "admin",
        subjectId: input.userId,
        subjectType: "user",
      },
    ],
    eventId: `${input.containerId}-create`,
    metadataDocumentId,
    organizationId: input.organizationId,
    referencedPrincipalHeads: [],
    signingPublicKey,
  });
  return {
    bundle: {
      event: {
        body: verified.event.body as Record<string, unknown>,
        event: verified.event.event as unknown as Record<string, unknown>,
        eventHash: verified.event.eventHash,
      },
      manifest: verified.manifest as unknown as Record<string, unknown>,
      manifestHash: verified.manifestHash,
      state: verified.state as unknown as Record<string, unknown>,
    },
    containerId: input.containerId,
    metadataDocumentId,
    organizationId: input.organizationId,
  };
}

test("cold start hydrates verified epoch-1 root roles offline while rejecting foreign or uncached roots", async () => {
  const ownRoot = await createRootManifestBundle({
    containerId: "own-root",
    organizationId: "own-org",
    userId: "victim-user",
  });
  const foreignRoot = await createRootManifestBundle({
    containerId: "foreign-root",
    organizationId: "foreign-org",
    userId: "attacker-user",
  });

  await withTestExecSql(
    "cold-start-stored-destination-roles",
    async (execSql) => {
      await defaultContainerContentsPersistence.ensureSchema(execSql);
      await ensureSqlTables(execSql, verifiedManifestBundleTables);

      for (const entry of [
        ownRoot,
        foreignRoot,
        {
          containerId: "uncached-root",
          metadataDocumentId: "uncached-root-metadata",
          organizationId: "uncached-org",
        },
      ]) {
        const doc = await createContainerMetadataDocument(entry.containerId);
        await defaultContainerContentsPersistence.saveContainer(
          execSql,
          {
            effectiveAccessLevel: "admin",
            icon: null,
            id: entry.containerId,
            metadataDocumentId: entry.metadataDocumentId,
            name: "/",
            organizationId: entry.organizationId,
            parentId: null,
            systemSlot: null,
          },
          {
            accessEpoch: 1,
            accessStateHash: `${entry.containerId}-state-hash`,
            contentKeyBundle: null,
            documentId: entry.metadataDocumentId,
            documentKekTargets: null,
            documentManifestBundle: null,
            id: entry.containerId,
            lastCommitLsn: "1",
            metadataUpdates: bytesToBase64(exportAllUpdates(doc)),
            snapshotEndVersion: "",
          },
        );
      }

      const rows = await verifiedManifestBundleRows([
        {
          bundle: toServedAccessManifestBundle(ownRoot.bundle),
          checkpoint: {
            epoch: 1,
            objectId: ownRoot.containerId,
            objectKind: "container",
            organizationId: ownRoot.organizationId,
          },
        },
        {
          bundle: toServedAccessManifestBundle(foreignRoot.bundle),
          checkpoint: {
            epoch: 1,
            objectId: foreignRoot.containerId,
            objectKind: "container",
            organizationId: foreignRoot.organizationId,
          },
        },
      ]);
      await getClientSQLitePersistenceRuntime(execSql).transaction(
        async (tx) => {
          await writeVerifiedManifestBundlesInTransaction(
            tx,
            rows,
            "2026-09-13T00:00:00.000Z",
          );
        },
      );

      const ownRuntime = createContainerContentsTestRuntime({
        containerId: ownRoot.containerId,
        domainScope: createDomainScope(),
        execSql,
        online: false,
        organizationId: ownRoot.organizationId,
        rootContainerId: ownRoot.containerId,
        userId: "victim-user",
      });
      const loaded = await loadLocalContainerStates({
        persistence: defaultContainerContentsPersistence,
        runtime: ownRuntime,
      });

      const stateFor = (organizationId: string, rootContainerId: string) => {
        const runtime = createContainerContentsTestRuntime({
          containerId: rootContainerId,
          domainScope: createDomainScope(),
          execSql,
          online: false,
          organizationId,
          rootContainerId,
          userId: "victim-user",
        });
        const storeState = createContainerContentsStoreState(
          runtime,
          defaultContainerContentsPersistence,
        );
        for (const entry of loaded) {
          storeState.containersById.set(entry.container.id, entry);
        }
        return storeState;
      };

      // Returning user offline with NO pre-login root: own verified root is usable!
      expect(
        findRootContainerState(
          stateFor(ownRoot.organizationId, ownRoot.containerId),
        )?.container.id,
      ).toBe(ownRoot.containerId);

      // Foreign-created co-admin root is STILL refused offline!
      expect(
        findRootContainerState(
          stateFor(foreignRoot.organizationId, foreignRoot.containerId),
        ),
      ).toBeNull();

      // Uncached remote root with no verified epoch-1 bundle fails closed!
      expect(
        findRootContainerState(stateFor("uncached-org", "uncached-root")),
      ).toBeNull();
    },
  );
});
