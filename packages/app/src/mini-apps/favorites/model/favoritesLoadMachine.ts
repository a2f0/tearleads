import type { FavoriteDocumentRow } from "./favoritesItemModel";

const EMPTY_DOCUMENTS_MAP: ReadonlyMap<string, FavoriteDocumentRow> = new Map();

export type FavoritesDocumentLoadState =
  | {
      readonly documentsByLocalId: ReadonlyMap<string, FavoriteDocumentRow>;
      readonly status: "idle";
    }
  | {
      readonly documentsByLocalId: ReadonlyMap<string, FavoriteDocumentRow>;
      readonly hasSettled: boolean;
      readonly requestId: number;
      readonly status: "loading";
    }
  | {
      readonly documentsByLocalId: ReadonlyMap<string, FavoriteDocumentRow>;
      readonly requestId: number;
      readonly status: "ready";
    }
  | {
      readonly documentsByLocalId: ReadonlyMap<string, FavoriteDocumentRow>;
      readonly hasSettled: boolean;
      readonly message: string;
      readonly requestId: number;
      readonly status: "error";
    };

export type FavoritesDocumentLoadEvent =
  | { readonly type: "reset" }
  | { readonly requestId: number; readonly type: "restart" }
  | { readonly requestId: number; readonly type: "start" }
  | {
      readonly documentsByLocalId: ReadonlyMap<string, FavoriteDocumentRow>;
      readonly requestId: number;
      readonly type: "resolve";
    }
  | {
      readonly message: string;
      readonly requestId: number;
      readonly type: "fail";
    };

export const INITIAL_FAVORITES_DOCUMENT_LOAD_STATE: FavoritesDocumentLoadState =
  {
    documentsByLocalId: EMPTY_DOCUMENTS_MAP,
    status: "idle",
  };

export function transitionFavoritesDocumentLoadState(
  state: FavoritesDocumentLoadState,
  event: FavoritesDocumentLoadEvent,
): FavoritesDocumentLoadState {
  switch (event.type) {
    case "reset":
      return state.status === "idle" && state.documentsByLocalId.size === 0
        ? state
        : INITIAL_FAVORITES_DOCUMENT_LOAD_STATE;
    case "restart":
      return {
        documentsByLocalId: EMPTY_DOCUMENTS_MAP,
        hasSettled: false,
        requestId: event.requestId,
        status: "loading",
      };
    case "start":
      return {
        documentsByLocalId: state.documentsByLocalId,
        hasSettled:
          state.status === "ready" ||
          ((state.status === "loading" || state.status === "error") &&
            state.hasSettled),
        requestId: event.requestId,
        status: "loading",
      };
    case "resolve":
      if (state.status !== "loading" || state.requestId !== event.requestId) {
        return state;
      }
      return {
        documentsByLocalId: event.documentsByLocalId,
        requestId: event.requestId,
        status: "ready",
      };
    case "fail":
      if (state.status !== "loading" || state.requestId !== event.requestId) {
        return state;
      }
      return {
        documentsByLocalId: state.documentsByLocalId,
        hasSettled: state.hasSettled,
        message: event.message,
        requestId: event.requestId,
        status: "error",
      };
  }
}
