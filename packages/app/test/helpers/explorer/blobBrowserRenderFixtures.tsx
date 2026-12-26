import type {
  BlobInfo,
  BlobInfoDocumentReference,
  BlobInfoInput,
  BlobStore,
} from "@tearleads/client-sdk";
import {
  useWindowBackActionValue,
  useWindowTitleBarActions,
  WindowMenuProvider,
} from "@tearleads/windowing";
import { type RenderResult, render } from "@testing-library/react";
import type { ComponentProps, ReactElement } from "react";
import { ExplorerBlobBrowserPanel } from "../../../src/mini-apps/explorer/detail/blob/ExplorerBlobBrowserPanel";
import type { BlobPickTarget } from "../../../src/mini-apps/shared/blob-pick/BlobPickProvider";
import { EMPTY_BLOB_STORE } from "./blobBrowserFixtures";

export const DEFAULT_BLOB_PICK_TARGET: BlobPickTarget = {
  containerId: "container-1",
  localId: "local-document-1",
  slotAccept: "image",
  slotId: "front-image",
  slotLabel: "Front Image",
};

export function createTestBlobStore(
  overrides: Partial<BlobStore> = {},
): BlobStore {
  return {
    ...EMPTY_BLOB_STORE,
    ...overrides,
  };
}

export function createTestBlobRow(
  overrides: Partial<BlobInfo> & { blobId?: string | null } = {},
): BlobInfo {
  const blobId = overrides.blobId === undefined ? "blob-1" : overrides.blobId;
  return {
    blobId,
    byteLength: 1,
    createdAt: null,
    documentCount: 1,
    key: blobId ? `blob:${blobId}` : "storage:storage-1",
    mimeType: "text/plain",
    name: null,
    organizationId: null,
    referenceCount: 0,
    references: [],
    storageKey: "storage-1",
    updatedAt: null,
    ...overrides,
  };
}

export function createTestBlobReference(
  overrides: Partial<BlobInfoDocumentReference> = {},
): BlobInfoDocumentReference {
  return {
    attachmentKind: "local",
    blobId: "blob-1",
    byteLength: 1,
    containerId: "container-1",
    createdAt: null,
    documentId: "document-1",
    documentKind: "note",
    documentTitle: "Linked Note",
    localId: "local-document-1",
    mimeType: "text/plain",
    name: "linked-note.txt",
    slotId: "slot-1",
    storageKey: "storage-1",
    updatedAt: null,
    ...overrides,
  };
}

export function createSequentialBlobRows(count: number): BlobInfo[] {
  return Array.from({ length: count }, (_, index) => {
    const rowNumber = index + 1;
    return createTestBlobRow({
      blobId: `blob-${rowNumber}`,
      byteLength: rowNumber,
      mimeType: rowNumber % 2 === 0 ? "image/png" : "text/plain",
      storageKey: `storage-${rowNumber}`,
      updatedAt: `2026-05-17T00:${String(index).padStart(2, "0")}:00.000Z`,
    });
  });
}

function ToolbarActionObserver(params: {
  onActions?: (
    actions: ReadonlyArray<{ disabled?: boolean | undefined; id: string }>,
  ) => void;
}): ReactElement {
  const actions = useWindowTitleBarActions();
  params.onActions?.(actions);

  return (
    <div aria-label="Toolbar" role="toolbar">
      {actions.map((action) => (
        <button
          aria-label={action.label}
          disabled={action.disabled}
          key={action.id}
          type="button"
          onClick={action.onClick}
        />
      ))}
    </div>
  );
}

function BackActionProbe(): ReactElement | null {
  const backAction = useWindowBackActionValue();
  return backAction ? (
    <button
      aria-label={backAction.label}
      type="button"
      onClick={backAction.onClick}
    />
  ) : null;
}

type BlobBrowserProps = ComponentProps<typeof ExplorerBlobBrowserPanel>;

export interface BlobBrowserTestOptions
  extends Partial<Omit<BlobBrowserProps, "loadBlobInfo">> {
  loadBlobInfo?: (
    input?: BlobInfoInput,
  ) => Promise<{ rows: ReadonlyArray<BlobInfo>; totalCount: number }>;
  rows?: ReadonlyArray<BlobInfo>;
}

export function createBlobBrowserElement(
  options: BlobBrowserTestOptions = {},
): ReactElement {
  const { loadBlobInfo, rows = [], ...rest } = options;
  const loader =
    loadBlobInfo ?? (async () => ({ rows, totalCount: rows.length }));
  return (
    <ExplorerBlobBrowserPanel
      blobStore={EMPTY_BLOB_STORE}
      loadBlobInfo={loader}
      nodes={[]}
      online={true}
      onCancelBlobPick={() => undefined}
      openDocumentInfoRoute={() => undefined}
      route={{ blobId: null, storageKey: null }}
      selectDocumentProjection={() => undefined}
      {...rest}
    />
  );
}

export function renderBlobBrowserPanel(
  options: BlobBrowserTestOptions = {},
): RenderResult {
  return render(createBlobBrowserElement(options));
}

export function createWindowedBlobBrowserTree(
  options: BlobBrowserTestOptions & {
    onToolbarActions?: (
      actions: ReadonlyArray<{ disabled?: boolean | undefined; id: string }>,
    ) => void;
    withBackProbe?: boolean;
    withToolbarObserver?: boolean;
  },
): ReactElement {
  const {
    onToolbarActions,
    withBackProbe = false,
    withToolbarObserver = false,
    ...panelOptions
  } = options;
  return (
    <WindowMenuProvider>
      {createBlobBrowserElement(panelOptions)}
      {withToolbarObserver ? (
        <ToolbarActionObserver
          {...(onToolbarActions !== undefined
            ? { onActions: onToolbarActions }
            : {})}
        />
      ) : null}
      {withBackProbe ? <BackActionProbe /> : null}
    </WindowMenuProvider>
  );
}
