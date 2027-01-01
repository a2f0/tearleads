import type {
  DocumentSearchDocumentRow,
  DocumentSearchResultRow,
  DocumentSearchSort,
  DocumentSearchSortKey,
} from "@tearleads/client-sdk";
import type { MouseEvent, Ref } from "react";
import type { AvatarUrlById } from "../../../document-types/shared/avatar/useAvatarUrls";

/** What a search host supplies for its results, in whichever view they show. */
export interface SearchResultHostProps {
  readonly avatarUrlByLocalId: AvatarUrlById;
  readonly contextRowKey: string | null;
  readonly isSearching: boolean;
  readonly onFocusSearch?: (() => boolean) | undefined;
  readonly onOpenContainer: (containerId: string) => void;
  readonly onOpenDocument: (row: DocumentSearchDocumentRow) => void;
  readonly onRowContextMenu: (
    event: MouseEvent<HTMLElement>,
    row: DocumentSearchResultRow,
  ) => void;
  readonly onSort: (key: DocumentSearchSortKey) => void;
  readonly sort: DocumentSearchSort;
}

/** What the grid and the table both draw the served window of results from. */
export interface SearchResultViewProps extends SearchResultHostProps {
  readonly frame?: HTMLDivElement | null | undefined;
  readonly frameRef: Ref<HTMLDivElement>;
  readonly matchCount?: number | undefined;
  readonly resetKey?: string | undefined;
  readonly rowHeight: number;
  readonly rowOffset: number;
  readonly rows: ReadonlyArray<DocumentSearchResultRow>;
  readonly totalCount: number;
}
