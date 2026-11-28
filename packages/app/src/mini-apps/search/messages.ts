// Messages other mini-apps send to Search over the mini-app bus.
// Kept import-free so the bus stays decoupled from mini-app implementations.
export type SearchScopeMessageTarget =
  | { readonly kind: "global" }
  | {
      readonly containerId: string;
      readonly includeSubfolders?: boolean;
      readonly kind: "folder";
    };

export interface SearchSetScopeMessage {
  readonly appId: "search";
  readonly initialQuery?: string;
  readonly scope: SearchScopeMessageTarget;
  readonly type: "set-scope";
}

export type SearchMiniAppMessage = SearchSetScopeMessage;
