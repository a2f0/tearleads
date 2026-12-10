// Messages other mini-apps send to Explorer over the mini-app bus.
// Kept import-free so the bus stays decoupled from mini-app implementations.
export interface ExplorerFocusContainerContentsMessage {
  readonly appId: "explorer";
  readonly containerId: string;
  readonly type: "focus-container-contents";
}

export interface ExplorerOpenDocumentFindMessage {
  readonly appId: "explorer";
  readonly localId: string;
  readonly query: string;
  readonly type: "open-document-find";
}

export type ExplorerMiniAppMessage =
  | ExplorerFocusContainerContentsMessage
  | ExplorerOpenDocumentFindMessage;
