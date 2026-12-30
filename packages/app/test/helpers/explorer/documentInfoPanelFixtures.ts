import type {
  BlobStore,
  ContainerNode,
  DocumentInfo,
  DocumentSummary,
} from "@tearleads/client-sdk";
import { syncedContainerDocumentObjectSyncState } from "@tearleads/client-sdk";
import type { RenderResult } from "@testing-library/react";
import { createElement } from "react";
import type { ExplorerAttributionUserLabelResolver } from "../../../src/mini-apps/explorer/detail/attributionDisplay";
import { ExplorerDocumentInfoPanel } from "../../../src/mini-apps/explorer/detail/document/ExplorerDocumentInfoPanel";
import {
  createAttributionDetails,
  createDocumentInfo,
  createRemoteInfoWith,
  verifiedAttributionSpan,
} from "../../../src/mini-apps/explorer/detail/document/ExplorerDocumentInfoSections.testFixtures";
import type { ExplorerAttributionProfileHydrationRequester } from "../../../src/mini-apps/explorer/hooks/explorerAttributionReadModel";
import type { SetExplorerDocumentIcon } from "../../../src/stores/explorer/useSetExplorerDocumentIcon";
import { renderInfoPage } from "./infoPage";

const nodes = [
  {
    id: "container-1",
    kind: "container",
    name: "Root",
    organizationId: "org-1",
    parentId: null,
    syncState: syncedContainerDocumentObjectSyncState,
  },
  {
    id: "archive-container",
    kind: "container",
    name: "Archive",
    organizationId: "org-1",
    parentId: "container-1",
    syncState: syncedContainerDocumentObjectSyncState,
  },
] satisfies ReadonlyArray<ContainerNode>;

const baseDocumentInfo = createDocumentInfo({
  attribution: createAttributionDetails({
    contributors: [
      {
        opCount: 7,
        writerKeyFingerprint: "writer-fingerprint-1",
        writerUserId: "writer-1",
      },
    ],
    spans: [
      {
        ...verifiedAttributionSpan,
        endCounter: 7,
        updateId: "update-1",
        writerKeyFingerprint: "writer-fingerprint-1",
        writerUserId: "writer-1",
      },
    ],
  }),
  local: { title: "Document" },
  remoteInfo: createRemoteInfoWith(),
});

export const documentInfo: DocumentInfo & {
  attribution: NonNullable<DocumentInfo["attribution"]>;
  remoteInfo: NonNullable<DocumentInfo["remoteInfo"]>;
} = baseDocumentInfo as DocumentInfo & {
  attribution: NonNullable<DocumentInfo["attribution"]>;
  remoteInfo: NonNullable<DocumentInfo["remoteInfo"]>;
};

export const documentSummary = {
  containerId: "container-1",
  documentId: "document-1",
  id: "local-document-1",
  title: "Document",
  updatedAt: "2026-06-20T10:00:00.000Z",
} satisfies DocumentSummary;

export interface DocumentInfoPanelTestInput {
  activateLinkedContainer?: (
    documentId: string,
    targetContainerId: string,
  ) => Promise<DocumentSummary | null>;
  attributionUserLabelResolver?:
    | ExplorerAttributionUserLabelResolver
    | undefined;
  canActivateLinkedContainer?: boolean | undefined;
  avatarBlobStore?: BlobStore | null | undefined;
  fallbackDocumentSummary: DocumentSummary | null;
  isContainerReadOnly?: ((containerId: string | null) => boolean) | undefined;
  loadDocumentInfo?: (localId: string) => Promise<DocumentInfo>;
  loadDocumentSummary?: (localId: string) => Promise<DocumentSummary | null>;
  localId?: string | undefined;
  logError?: ((message: string | Error, cause?: unknown) => void) | undefined;
  requestAttributionProfileHydration?:
    | ExplorerAttributionProfileHydrationRequester
    | undefined;
  setDocumentIcon?: SetExplorerDocumentIcon | undefined;
  setSelectedId?: ((id: string | null) => void) | undefined;
  showDocumentEditRanges?: boolean | undefined;
  showLinkedDocumentActivationControls?: boolean | undefined;
  unlinkDocument?: (
    documentId: string,
    removedContainerId: string,
  ) => Promise<DocumentSummary | null>;
}

export function renderDocumentInfoPanel(
  input: DocumentInfoPanelTestInput,
): RenderResult {
  return renderInfoPage(
    createElement(ExplorerDocumentInfoPanel, panelProps(input)),
  );
}

export function panelProps(input: DocumentInfoPanelTestInput) {
  return {
    activateLinkedContainer:
      input.activateLinkedContainer ?? (async () => null),
    attributionUserLabelResolver: input.attributionUserLabelResolver,
    canActivateLinkedContainer: input.canActivateLinkedContainer ?? true,
    canMutateDocumentLinks: true,
    containerId: "container-1",
    avatarBlobStore: input.avatarBlobStore,
    documentTitle: undefined,
    fallbackDocumentSummary: input.fallbackDocumentSummary,
    isContainerReadOnly: input.isContainerReadOnly,
    linkedContainerIdsByDocumentId: new Map([
      ["document-1", ["container-1", "archive-container"]],
    ]),
    loadDocumentInfo: input.loadDocumentInfo ?? (async () => documentInfo),
    loadDocumentSummary:
      input.loadDocumentSummary ?? (async () => documentSummary),
    localId: input.localId ?? "local-document-1",
    logError: input.logError ?? (() => undefined),
    nodes,
    openBlobBrowserRoute: () => undefined,
    requestAttributionProfileHydration:
      input.requestAttributionProfileHydration ?? (() => undefined),
    setDocumentIcon: input.setDocumentIcon,
    setSelectedId: input.setSelectedId ?? (() => undefined),
    showDocumentEditRanges: input.showDocumentEditRanges ?? false,
    showLinkedDocumentActivationControls:
      input.showLinkedDocumentActivationControls ?? false,
    unlinkDocument: input.unlinkDocument ?? (async () => null),
  };
}
