// Messages other mini-apps send to Explorer over the mini-app bus.
// Kept import-free so the bus stays decoupled from mini-app implementations.
export interface ExplorerFocusContainerContentsMessage {
  readonly appId: "explorer";
  readonly containerId: string;
  readonly type: "focus-container-contents";
}

export type ExplorerMiniAppMessage = ExplorerFocusContainerContentsMessage;
