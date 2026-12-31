import { afterEach, expect, test } from "bun:test";
import { sha256Hex } from "@tearleads/crypto";
import { act, cleanup, waitFor } from "@testing-library/react";
import { useState } from "react";
import {
  bootRealEngineAppRuntime,
  listEngineContainerDocumentIds,
  upsertEngineTestContainer,
} from "../../../test/helpers/engine/rustEngineStoreTestHarness";
import {
  type AppDocumentContextValue,
  DocumentsProvider,
  useDocument,
  useDocumentReadOnly,
} from "./DocumentsProvider";

afterEach(cleanup);

test("DocumentsProvider full interactive CRDT, attachments, relink, restore, and readOnly lifecycle against the real Rust engine", async () => {
  const captured: {
    doc: AppDocumentContextValue | null;
    readOnly: boolean;
    trashDoc: AppDocumentContextValue | null;
    trashReadOnly: boolean;
  } = {
    doc: null,
    readOnly: false,
    trashDoc: null,
    trashReadOnly: false,
  };

  function EditableProbe() {
    captured.doc = useDocument();
    captured.readOnly = useDocumentReadOnly();
    return null;
  }

  function ReadOnlyProbe() {
    captured.trashDoc = useDocument();
    captured.trashReadOnly = useDocumentReadOnly();
    return null;
  }

  const rootId = "22222222-2222-4222-8222-222222222222";
  const secondFolderId = "55555555-5555-4555-8555-555555555555";
  const localId = "doc-wave8a-editable";

  const booted = await bootRealEngineAppRuntime({
    children: (
      <>
        <DocumentsProvider
          containerId={rootId}
          initialDocumentKind="contact"
          initialText=""
          localId={localId}
        >
          <EditableProbe />
        </DocumentsProvider>
        <DocumentsProvider
          containerId={rootId}
          localId="doc-wave8a-trashed"
          readOnly
        >
          <ReadOnlyProbe />
        </DocumentsProvider>
      </>
    ),
    rootContainerId: rootId,
    runtimePeerSeed: "wave8a-doc-peer",
  });

  try {
    await waitFor(
      () => {
        expect(captured.doc?.ready).toBe(true);
        expect(captured.doc?.canWrite).toBe(true);
        expect(captured.doc?.canAttach).toBe(true);
      },
      { timeout: 10_000 },
    );
    expect(captured.readOnly).toBe(false);

    // Host readOnly (Trash) still clamps write & attach gates to false.
    await waitFor(() => {
      expect(captured.trashDoc?.ready).toBe(true);
    });
    expect(captured.trashReadOnly).toBe(true);
    expect(captured.trashDoc?.canWrite).toBe(false);
    expect(captured.trashDoc?.canAttach).toBe(false);

    // 1. setText + setStructuredFields + setIcon
    await act(async () => {
      await captured.doc?.setText("Initial body text");
      await captured.doc?.setStructuredFields("contact", {
        firstName: "Ada",
        lastName: "Lovelace",
      });
      expect(await captured.doc?.setIcon("lucide:user")).toBe(true);
    });
    expect(captured.doc?.text).toBe("Initial body text");
    expect(captured.doc?.structuredFields).toMatchObject({ firstName: "Ada" });
    expect(captured.doc?.icon).toBe("lucide:user");

    // 2. addRow + updateRowFields + removeRow
    let addedRowId: string | null = null;
    await act(async () => {
      addedRowId =
        (await captured.doc?.addRow({ city: "London", label: "Home" })) ?? null;
    });
    expect(addedRowId).not.toBeNull();
    if (!addedRowId) return;
    expect(captured.doc?.rows).toHaveLength(1);
    expect(captured.doc?.rows[0]?.fields).toMatchObject({ city: "London" });

    await act(async () => {
      await captured.doc?.updateRowFields(addedRowId as string, {
        city: "Cambridge",
      });
    });
    expect(captured.doc?.rows[0]?.fields).toMatchObject({ city: "Cambridge" });

    await act(async () => {
      await captured.doc?.removeRow(addedRowId as string);
    });
    expect(captured.doc?.rows).toHaveLength(0);

    // 3. attachFiles, which stores the encrypted file, replaceAttachment, and removeAttachment
    const payloadV1 = new TextEncoder().encode("hello-attachment-v1");
    act(() => {
      captured.doc?.attachFiles([
        { bytes: payloadV1, mimeType: "text/plain", name: "hello.txt" },
      ]);
    });
    await waitFor(() => {
      expect(captured.doc?.attachments).toHaveLength(1);
    });
    const firstSlotId = captured.doc?.attachments[0]?.slotId;
    expect(firstSlotId).toBeString();
    if (!firstSlotId) return;
    const storageKeyV1 =
      captured.doc?.attachmentStorageKeyBySlotId[firstSlotId];
    expect(storageKeyV1).toBeString();
    if (storageKeyV1) {
      const readBlobRes = await booted.client.dispatch({
        method: "readBlob",
        storageKey: storageKeyV1,
      });
      expect(readBlobRes.kind).toBe("blobRead");
      if (readBlobRes.kind === "blobRead") {
        expect(new TextDecoder().decode(readBlobRes.bytes ?? undefined)).toBe(
          "hello-attachment-v1",
        );
      }
    }

    const payloadV2 = new TextEncoder().encode("hello-attachment-v2");
    await act(async () => {
      await captured.doc?.replaceAttachment(firstSlotId, {
        bytes: payloadV2,
        mimeType: "text/plain",
        name: "hello-v2.txt",
      });
    });
    expect(captured.doc?.attachments[0]?.name).toBe("hello-v2.txt");

    act(() => {
      captured.doc?.removeAttachment(firstSlotId);
    });
    await waitFor(() => {
      expect(captured.doc?.attachments).toHaveLength(0);
    });

    // 4. restoreContent (closes session -> restores in Rust -> reopens session)
    // Also verify onAttachmentsRestored checks actual blob existence (1 present, 1 missing).
    const presentSha = await sha256Hex(payloadV1);
    const missingSha = "e".repeat(64);
    let restored = false;
    const attachmentReports: Array<{
      failedCount: number;
      missingCount: number;
      recoveredCount: number;
    }> = [];
    await act(async () => {
      restored =
        (await captured.doc?.restoreContent(
          {
            attachments: [
              {
                byteLength: payloadV1.byteLength,
                contentSha256: presentSha,
                mimeType: "text/plain",
                name: "hello.txt",
                slotId: "restore-slot-present",
              },
              {
                byteLength: 10,
                contentSha256: missingSha,
                mimeType: "text/plain",
                name: "gone.txt",
                slotId: "restore-slot-missing",
              },
            ],
            rows: [],
            structuredFields: { firstName: "Grace", lastName: "Hopper" },
            text: "Restored content body",
          },
          {
            onAttachmentsRestored: (report) => {
              attachmentReports.push(report);
            },
          },
        )) ?? false;
    });
    expect(restored).toBe(true);
    expect(attachmentReports).toEqual([
      {
        failedCount: 0,
        missingCount: 1,
        recoveredCount: 1,
      },
    ]);
    expect(captured.doc?.text).toBe("Restored content body");
    expect(captured.doc?.structuredFields).toMatchObject({
      firstName: "Grace",
    });

    // 5. relink document to a second container
    await upsertEngineTestContainer(booted.client, {
      displayName: "Destination",
      id: secondFolderId,
      organizationId: booted.organizationId,
      parentId: rootId,
    });
    let relinkedSummary = null;
    await act(async () => {
      relinkedSummary = await captured.doc?.relink({
        accessEpoch: 1,
        containerId: secondFolderId,
        documentId: null,
        localId,
      });
    });
    expect(relinkedSummary).not.toBeNull();
    expect(
      await listEngineContainerDocumentIds(booted.client, secondFolderId),
    ).toContain(localId);
    expect(
      await listEngineContainerDocumentIds(booted.client, rootId),
    ).not.toContain(localId);
  } finally {
    booted.unmount();
  }
}, 20_000);

test("DocumentsProvider enforces access-plane read-only permissions even when host readOnly is false", async () => {
  const captured: {
    doc: AppDocumentContextValue | null;
    mountDoc: ((mount: boolean) => void) | null;
  } = { doc: null, mountDoc: null };
  const readOnlyFolderId = "88888888-8888-4888-8888-888888888888";
  const localId = "doc-wave8a-readonly-access";

  function Probe() {
    captured.doc = useDocument();
    return null;
  }

  function MountController() {
    const [mounted, setMounted] = useState(false);
    captured.mountDoc = setMounted;
    return mounted ? (
      <DocumentsProvider containerId={readOnlyFolderId} localId={localId}>
        <Probe />
      </DocumentsProvider>
    ) : null;
  }

  const booted = await bootRealEngineAppRuntime({
    children: <MountController />,
    runtimePeerSeed: "wave8a-ro-peer",
  });
  try {
    await booted.client.dispatch({
      method: "upsertContainer",
      params: {
        displayName: "Shared Read Only",
        effectiveAccessLevel: "read",
        id: readOnlyFolderId,
        organizationId: booted.organizationId,
        parentId: booted.rootContainerId,
      },
    });
    await booted.client.dispatch({
      method: "saveDocument",
      params: {
        containerId: readOnlyFolderId,
        documentKind: "note",
        effectiveAccessLevel: "read",
        localId,
        organizationId: booted.organizationId,
        text: "Locked shared note",
      },
    });

    act(() => {
      captured.mountDoc?.(true);
    });
    await waitFor(
      () => {
        expect(captured.doc?.ready).toBe(true);
      },
      { timeout: 10_000 },
    );
    expect(captured.doc?.effectiveAccessLevel).toBe("read");
    expect(captured.doc?.canWrite).toBe(false);
    expect(captured.doc?.canAttach).toBe(false);
    expect(captured.doc?.text).toBe("Locked shared note");

    // Attempting a write on a read-only access-plane document is refused.
    await act(async () => {
      await captured.doc?.setText("Unauthorized edit");
    });
    expect(captured.doc?.text).toBe("Locked shared note");

    // Unmounting releases the interactive Rust editing session cleanly.
    act(() => {
      captured.mountDoc?.(false);
    });
    await waitFor(async () => {
      const closeRes = await booted.client.dispatch({
        localId,
        method: "closeDocumentSession",
      });
      expect(closeRes.kind).toBe("documentSessionClosed");
      if (closeRes.kind === "documentSessionClosed") {
        expect(closeRes.result.closed).toBe(false);
      }
    });
  } finally {
    booted.unmount();
  }
}, 15_000);
