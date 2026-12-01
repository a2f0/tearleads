import { expect, test } from "bun:test";
import { generateKemSeedAndKeyPair } from "@tearleads/crypto";
import { createTestExecSql } from "@tearleads/test-utils";
import { createContainerContentsTestRuntime } from "../../../../test/helpers/workflows/containerContentsTestRuntime";
import { createDomainScope } from "../../../data/shared/domainScope";
import { createTestContainerState } from "../../../workflows/container-contents/container-state/containerState.testFixtures";
import { defaultContainerContentsPersistence } from "../../../workflows/container-contents/containerPersistence";
import { needsContainerMetadataSyncPass } from "../../../workflows/container-contents/metadata/metadataSyncEligibility";
import { createContainerContentsStoreState } from "../state";
import {
  findOwedContainerMetadataRead,
  keptContainerMetadataSignals,
} from "./metadataRevalidation";
import { selectFoldersForMetadataSync } from "./metadataSyncFolderSelection";

test("selectFoldersForMetadataSync skips synced idle folders while selecting durable owed revalidations even when unqueued in memory", async () => {
  const { close, execSql } = await createTestExecSql("metadata-folder-select");
  try {
    await defaultContainerContentsPersistence.ensureSchema(execSql);
    const runtime = createContainerContentsTestRuntime({
      domainScope: createDomainScope(),
      encapsulationKeyPair: generateKemSeedAndKeyPair(),
      execSql,
      organizationId: "org-1",
    });
    const state = createContainerContentsStoreState(
      runtime,
      defaultContainerContentsPersistence,
    );

    const markCurrentReadState = (
      folder: ReturnType<typeof createTestContainerState>,
    ) => {
      folder.record.contentKeyBundle = '{"bundle":1}';
      folder.record.documentKekTargets = '{"targets":1}';
      folder.record.documentManifestBundle = '{"manifest":1}';
      folder.record.lastCommitLsn = "0/1";
    };

    const idleSynced = createTestContainerState({
      id: "folder-idle",
      organizationId: "org-1",
      parentId: null,
    });
    markCurrentReadState(idleSynced);

    const durableOwed = createTestContainerState({
      id: "folder-owed",
      organizationId: "org-1",
      parentId: null,
    });
    durableOwed.record.documentId = "meta-owed";
    markCurrentReadState(durableOwed);

    const neverPulled = createTestContainerState({
      id: "folder-cold",
      organizationId: "org-1",
      parentId: null,
    });
    neverPulled.record.metadataUpdates = "";

    await defaultContainerContentsPersistence.requestContainerMetadataRevalidation(
      execSql,
      { advertisedUpdateCount: 3, documentId: "meta-owed" },
    );
    // Intentionally leave state.metadataDocumentIdsNeedingSync empty to verify
    // durable `owedByDocumentId` rows still select the folder for settlement.
    const selected = await selectFoldersForMetadataSync({
      candidates: [idleSynced, durableOwed, neverPulled],
      isCurrent: () => true,
      state,
    });

    expect(selected?.folders.map((folder) => folder.container.id)).toEqual([
      "folder-owed",
      "folder-cold",
    ]);
    expect(selected?.owedByDocumentId?.get("meta-owed")).toMatchObject({
      advertisedUpdateCount: 3,
      documentId: "meta-owed",
    });

    // Containers with no remote metadata document ID are never eligible for sync.
    const noDocId = createTestContainerState({
      id: "folder-no-doc",
      organizationId: "org-1",
      parentId: null,
    });
    noDocId.record.documentId = null;
    expect(
      needsContainerMetadataSyncPass(noDocId, {
        forceReadSync: true,
        hasPendingUpdates: true,
      }),
    ).toBe(false);

    // If a listing renews `advertisedUpdateCount` (3 -> 5) between selection's
    // snapshot (`owedByDocumentId`) and the folder's post-pull check, comparing
    // `owedRead` (5) against `owedReadBefore` (3) keeps signals and schedules
    // a follow-up read.
    const owedReadBefore = selected?.owedByDocumentId?.get("meta-owed") ?? null;
    await defaultContainerContentsPersistence.requestContainerMetadataRevalidation(
      execSql,
      { advertisedUpdateCount: 5, documentId: "meta-owed" },
    );
    const owedReadAfter = await findOwedContainerMetadataRead(state, {
      documentId: "meta-owed",
      execSql,
    });
    const kept = await keptContainerMetadataSignals({
      containerState: durableOwed,
      execSql,
      owedRead: owedReadAfter,
      owedReadBefore,
      synced: { record: durableOwed.record } as never,
    });
    expect(kept).toEqual({ followUp: true, keep: true });
  } finally {
    await close();
  }
});
