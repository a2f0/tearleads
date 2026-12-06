import { expect, test } from "bun:test";
import { createTestExecSql } from "@tearleads/test-utils";
import { createBlobAttachmentServiceFixture } from "../../../../../test/helpers/workflows/blobAttachmentServiceFixture";
import {
  createBlobBytesResponse,
  createFixtureBinding,
  createUploadedAttachmentFixture,
} from "../../../../../test/helpers/workflows/blobHydration";
import { createMaterializedSyncFixture } from "../../../../../test/helpers/workflows/materializedSyncFixture";
import {
  type DocumentAttachment,
  getDocumentAttachments,
} from "../../../../data/documents/documentContent";
import { defaultDocumentProjectorRegistry } from "../../../../data/documents/documentKinds";
import { sqlDocumentsPersistence } from "../../../../data/persistence/documents/documentsPersistence";
import { createDomainScope } from "../../../../data/shared/domainScope";
import {
  attachmentContentSha256,
  createMemoryBlobStore,
} from "../../../../workflows/blobs";
import type { PrincipalPolicyService } from "../../../../workflows/principals/principalPolicyService";
import type { DocumentsRuntime } from "../../types";
import { attachFilesToDocumentStore } from "../attachments";
import { noopDocumentStorePersistenceEffects } from "../documentStore.testFixtures";
import { ensureDocumentStoreReady } from "../initialization";
import { createDocumentStoreState, type DocumentStoreState } from "../state";
import { restoreDocumentStoreContent } from "./restoreContent";

const noop = () => undefined;

function utf8(text: string): Uint8Array<ArrayBuffer> {
  return new Uint8Array(new TextEncoder().encode(text));
}

function liveAttachments(state: DocumentStoreState): DocumentAttachment[] {
  if (!state.doc) throw new Error("Expected initialized document");
  return getDocumentAttachments(state.doc);
}

async function openAttachmentRestoreStore(input: {
  readonly blobAttachments?: DocumentsRuntime["blobAttachments"];
  readonly blobStore?: ReturnType<typeof createMemoryBlobStore>;
  readonly documentId?: string | null;
  readonly encapsulationKeyPair?: DocumentsRuntime["crypto"]["encapsulationKeyPair"];
  readonly execSql: DocumentsRuntime["infra"]["execSql"];
  readonly localId: string;
  readonly online?: boolean;
  readonly principalPolicies?: PrincipalPolicyService;
}): Promise<{
  readonly blobStore: ReturnType<typeof createMemoryBlobStore>;
  readonly state: DocumentStoreState;
}> {
  const blobStore = input.blobStore ?? createMemoryBlobStore();
  const runtime = {
    apiClient: {} as DocumentsRuntime["apiClient"],
    auth: {
      isAuthenticated: Boolean(input.online),
      organizationId: "org-1",
      userId: "user-1",
    },
    blobAttachments: input.blobAttachments ?? ({} as never),
    crypto: {
      encapsulationKeyPair: input.encapsulationKeyPair ?? {
        publicKey: new Uint8Array(32),
        secretKey: new Uint8Array(32),
      },
      signingFingerprint: null,
      signingKeyPair: null,
    },
    infra: {
      blobStore,
      dbStatus: "ready",
      documentProjectors: defaultDocumentProjectorRegistry,
      execSql: input.execSql,
    },
    principalPolicies:
      input.principalPolicies ??
      ({
        createWarmer: () => async () => undefined,
      } as unknown as PrincipalPolicyService),
    resolveTrustedUserIdentity: async () => null,
    state: {
      containerId: "container",
      domainScope: createDomainScope(),
      events: [],
      online: Boolean(input.online),
      peerScope: null,
    },
    util: { log: noop, logError: noop },
  } as unknown as DocumentsRuntime;

  const state = createDocumentStoreState(
    input.localId,
    runtime,
    sqlDocumentsPersistence,
    noopDocumentStorePersistenceEffects,
    input.documentId ?? null,
    "seed",
  );
  if (!(await ensureDocumentStoreReady(state, noop))) {
    throw new Error("Expected store to initialize");
  }
  return { blobStore, state };
}

test("restoreContent reuses verified local blob bytes and keeps unrelated live attachments", async () => {
  const { close, execSql } = await createTestExecSql("restore-att-local");
  try {
    await sqlDocumentsPersistence.ensureSchema(execSql);
    const { blobStore, state } = await openAttachmentRestoreStore({
      execSql,
      localId: "doc-local-reuse",
    });

    const liveBytes = utf8("unrelated live file");
    await attachFilesToDocumentStore(state, noop, [
      { bytes: liveBytes, mimeType: "text/plain", name: "live.txt" },
    ]);

    const missingBytes = utf8("cached locally");
    const missingSha = await attachmentContentSha256(missingBytes);
    const missingTarget: DocumentAttachment = {
      byteLength: missingBytes.byteLength,
      contentSha256: missingSha,
      mimeType: "text/plain",
      name: "cached.txt",
      slotId: "slot-cached",
    };
    await blobStore.writeBytes("local-cache-key", missingBytes);
    state.attachmentStorageKeyBySlotId["slot-cached"] = "local-cache-key";

    const restored = await restoreDocumentStoreContent(state, noop, {
      attachments: [missingTarget],
      rows: [],
      structuredFields: {},
      text: "restored text",
    });

    expect(restored).toBe(true);
    const attachments = liveAttachments(state);
    expect(attachments.map((item) => item.name).sort()).toEqual([
      "cached.txt",
      "live.txt",
    ]);
    expect(state.snapshot.text).toBe("restored text");
  } finally {
    close();
  }
});

test("restoreContent skips remote recovery when every target attachment already matches live", async () => {
  const { close, execSql } = await createTestExecSql("restore-att-skip");
  try {
    await sqlDocumentsPersistence.ensureSchema(execSql);
    let remoteLists = 0;
    const fixture = await createUploadedAttachmentFixture();
    const service = createBlobAttachmentServiceFixture({
      api: {
        getDocumentWriterProjection: async () => fixture.writerProjection,
        getRecoverableDocumentAttachmentBytes: async () => null,
        listRecoverableDocumentAttachments: async () => {
          remoteLists += 1;
          return [];
        },
      },
      encapsulationSecretKey: fixture.secretKey,
      execSql,
    });
    const { state } = await openAttachmentRestoreStore({
      blobAttachments: service,
      documentId: fixture.writerProjection.documentId,
      encapsulationKeyPair: {
        publicKey: new Uint8Array(32),
        secretKey: fixture.secretKey,
      },
      execSql,
      localId: "doc-skip-matching",
      online: true,
    });

    await attachFilesToDocumentStore(state, noop, [
      { bytes: fixture.bytes, mimeType: "text/plain", name: "existing.txt" },
    ]);
    const live = liveAttachments(state)[0];
    if (!live) throw new Error("Expected attached slot");

    const restored = await restoreDocumentStoreContent(state, noop, {
      attachments: [live],
      rows: [],
      structuredFields: {},
      text: "updated text",
    });

    expect(restored).toBe(true);
    expect(remoteLists).toBe(0);
    expect(liveAttachments(state)).toHaveLength(1);
  } finally {
    close();
  }
});

test("restoreContent performs partial remote recovery and aborts cleanly if stillCurrent expires mid-download", async () => {
  const fixture = await createUploadedAttachmentFixture();
  await sqlDocumentsPersistence.ensureSchema(fixture.execSql);
  const recoverable = {
    ...createFixtureBinding(fixture),
    detachedAt: "2026-06-01T00:00:00.000Z",
  };
  const prunedTarget: DocumentAttachment = {
    byteLength: 5,
    contentSha256: "f".repeat(64),
    mimeType: "text/plain",
    name: "pruned.txt",
    slotId: "slot-pruned",
  };

  let expireDuringDownload = false;
  let current = true;
  const service = createBlobAttachmentServiceFixture({
    api: {
      getDocumentWriterProjection: async () => fixture.writerProjection,
      getRecoverableDocumentAttachmentBytes: async (_documentId, blobId) => {
        if (expireDuringDownload) {
          current = false;
        }
        return createBlobBytesResponse({
          blobId,
          encryptedBytes: fixture.stagedBlob.encryptedBytes,
          sha256: fixture.stagedBlob.sha256,
        });
      },
      listRecoverableDocumentAttachments: async () => [recoverable],
    },
    encapsulationSecretKey: fixture.secretKey,
    execSql: fixture.execSql,
  });

  // 1. Guard expiring mid-download aborts attachment write without throwing.
  expireDuringDownload = true;
  const aborted = await openAttachmentRestoreStore({
    blobAttachments: service,
    documentId: fixture.writerProjection.documentId,
    encapsulationKeyPair: {
      publicKey: new Uint8Array(32),
      secretKey: fixture.secretKey,
    },
    execSql: fixture.execSql,
    localId: "doc-expire-mid-download",
    online: true,
  });
  aborted.state.resolveProjectionUserKey = fixture.resolveProjectionUserKey;
  expect(
    await restoreDocumentStoreContent(
      aborted.state,
      noop,
      {
        attachments: [fixture.attachment],
        rows: [],
        structuredFields: {},
        text: "text before expire",
      },
      { stillCurrent: () => current },
    ),
  ).toBe(true);
  expect(liveAttachments(aborted.state)).toEqual([]);

  // 2. Partial recovery on the same store: available attachment restores while
  // pruned one skips without breaking text restore, and onAttachmentsRestored
  // reports the exact partial outcome.
  expireDuringDownload = false;
  current = true;
  const attachmentOutcomes: Array<{
    readonly failedCount: number;
    readonly missingCount: number;
    readonly recoveredCount: number;
  }> = [];
  expect(
    await restoreDocumentStoreContent(
      aborted.state,
      noop,
      {
        attachments: [fixture.attachment, prunedTarget],
        rows: [],
        structuredFields: {},
        text: "partial restored",
      },
      {
        onAttachmentsRestored: (result) => attachmentOutcomes.push(result),
      },
    ),
  ).toBe(true);
  expect(aborted.state.snapshot.text).toBe("partial restored");
  expect(liveAttachments(aborted.state).map((item) => item.slotId)).toEqual([
    fixture.attachment.slotId,
  ]);
  expect(attachmentOutcomes).toEqual([
    { failedCount: 1, missingCount: 2, recoveredCount: 1 },
  ]);
});

test("restoreContent recovers two missing remote attachments in sequence under one restore call", async () => {
  const documentFixture = await createMaterializedSyncFixture();
  const first = await createUploadedAttachmentFixture({
    bindingId: "550e8400-e29b-41d4-a716-446655440571",
    blobId: "550e8400-e29b-41d4-a716-446655440570",
    bytes: utf8("first recovered payload"),
    documentFixture,
    slotId: "slot-first",
  });
  const second = await createUploadedAttachmentFixture({
    bindingId: "550e8400-e29b-41d4-a716-446655440581",
    blobId: "550e8400-e29b-41d4-a716-446655440580",
    bytes: utf8("second recovered payload"),
    documentFixture,
    slotId: "slot-second",
  });
  await sqlDocumentsPersistence.ensureSchema(first.execSql);
  const firstRecoverable = {
    ...createFixtureBinding(first),
    detachedAt: "2026-06-01T01:00:00.000Z",
  };
  const secondRecoverable = {
    ...createFixtureBinding(second),
    detachedAt: "2026-06-01T02:00:00.000Z",
  };

  const firstAttachment = first.attachment;
  const secondAttachment: DocumentAttachment = {
    ...second.attachment,
    name: "second.txt",
  };
  const service = createBlobAttachmentServiceFixture({
    api: {
      getDocumentWriterProjection: async () => documentFixture.writerProjection,
      getRecoverableDocumentAttachmentBytes: async (_documentId, blobId) => {
        if (blobId === first.blobId) {
          return createBlobBytesResponse({
            blobId,
            encryptedBytes: first.stagedBlob.encryptedBytes,
            sha256: first.stagedBlob.sha256,
          });
        }
        return createBlobBytesResponse({
          blobId,
          encryptedBytes: second.stagedBlob.encryptedBytes,
          sha256: second.stagedBlob.sha256,
        });
      },
      listRecoverableDocumentAttachments: async (_documentId, options) => {
        if (options?.slotId === firstAttachment.slotId) {
          return [firstRecoverable];
        }
        if (options?.slotId === secondAttachment.slotId) {
          return [secondRecoverable];
        }
        return [];
      },
    },
    encapsulationSecretKey: documentFixture.secretKey,
    execSql: first.execSql,
  });

  // Restore two missing slots in one call, both recovered remotely via the
  // detached-recovery API and committed in sequence without clobbering.
  const { blobStore, state } = await openAttachmentRestoreStore({
    blobAttachments: service,
    documentId: documentFixture.writerProjection.documentId,
    encapsulationKeyPair: {
      publicKey: documentFixture.publicKey,
      secretKey: documentFixture.secretKey,
    },
    execSql: first.execSql,
    localId: "doc-multi-restore",
    online: true,
  });
  state.resolveProjectionUserKey = documentFixture.resolveProjectionUserKey;

  expect(
    await restoreDocumentStoreContent(state, noop, {
      attachments: [firstAttachment, secondAttachment],
      rows: [],
      structuredFields: {},
      text: "two attachments restored",
    }),
  ).toBe(true);
  expect(
    liveAttachments(state)
      .map((item) => item.slotId)
      .sort(),
  ).toEqual(["slot-first", "slot-second"]);
  const firstKey = state.attachmentStorageKeyBySlotId["slot-first"];
  const secondKey = state.attachmentStorageKeyBySlotId["slot-second"];
  expect(firstKey).toBeDefined();
  expect(secondKey).toBeDefined();
  expect(await blobStore.readBytes(firstKey ?? "")).toEqual(first.bytes);
  expect(await blobStore.readBytes(secondKey ?? "")).toEqual(second.bytes);
});

test("restoreContent rolls back cleanly if stillCurrent expires mid-staging during re-attach", async () => {
  const { close, execSql } = await createTestExecSql("restore-att-mid-stage");
  try {
    await sqlDocumentsPersistence.ensureSchema(execSql);
    const innerBlobStore = createMemoryBlobStore();
    let current = true;
    const stagedKeys: string[] = [];
    const blobStore: ReturnType<typeof createMemoryBlobStore> = {
      deleteBytes: (key, assertCurrent) =>
        innerBlobStore.deleteBytes(key, assertCurrent),
      openByteSource: (key) => innerBlobStore.openByteSource(key),
      readBytes: (key) => innerBlobStore.readBytes(key),
      writeBytes: (key, bytes, assertCurrent) =>
        innerBlobStore.writeBytes(key, bytes, assertCurrent),
      writeByteSource: async (key, source, assertCurrent) => {
        await innerBlobStore.writeByteSource(key, source, assertCurrent);
        stagedKeys.push(key);
        // Expire the caller's guard after staging bytes, before SQLite persist.
        current = false;
      },
    };
    const { state } = await openAttachmentRestoreStore({
      blobStore,
      execSql,
      localId: "doc-mid-stage-abort",
    });

    const missingBytes = utf8("cached locally before abort");
    const missingTarget: DocumentAttachment = {
      byteLength: missingBytes.byteLength,
      contentSha256: await attachmentContentSha256(missingBytes),
      mimeType: "text/plain",
      name: "aborted.txt",
      slotId: "slot-aborted",
    };
    await innerBlobStore.writeBytes("local-cache-key", missingBytes);
    state.attachmentStorageKeyBySlotId["slot-aborted"] = "local-cache-key";

    expect(
      await restoreDocumentStoreContent(
        state,
        noop,
        {
          attachments: [missingTarget],
          rows: [],
          structuredFields: {},
          text: "text committed before re-attach aborted",
        },
        { stillCurrent: () => current },
      ),
    ).toBe(true);

    expect(stagedKeys).toHaveLength(1);
    expect(liveAttachments(state)).toEqual([]);
    // Staged bytes were cleaned up and no pending attachment row persisted.
    expect(await innerBlobStore.readBytes(stagedKeys[0] ?? "")).toBeNull();
    expect(
      await sqlDocumentsPersistence.listPendingAttachments(
        execSql,
        "doc-mid-stage-abort",
      ),
    ).toEqual([]);
  } finally {
    close();
  }
});
