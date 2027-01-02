import type {
  ContainerItemRow,
  ContainerItemSort,
  ContainerItemSortKey,
} from "@tearleads/client-sdk";
import type { MouseEvent, Ref } from "react";
import type { AvatarUrlById } from "../../../document-types/shared/avatar/useAvatarUrls";

/** What the grid and the table both take. */
export interface FavoritesListProps {
  readonly avatarUrlByLocalId: AvatarUrlById;
  readonly contextRowKey: string | null;
  readonly currentSelfContactLocalId: string | null | undefined;
  readonly currentSigningFingerprint: string | null | undefined;
  readonly currentUserId: string | null | undefined;
  readonly error: string | null;
  readonly frame: HTMLDivElement | null;
  readonly frameRef: Ref<HTMLDivElement>;
  readonly isLoading: boolean;
  readonly onItemContextMenu: (
    event: MouseEvent<HTMLElement>,
    row: ContainerItemRow,
  ) => void;
  readonly onOpenExplorer: () => void;
  readonly onOpenItem: (row: ContainerItemRow) => void;
  readonly onSort: (key: ContainerItemSortKey) => void;
  readonly resetKey: string;
  readonly rowHeight: number;
  readonly rowOffset: number;
  readonly rows: ReadonlyArray<ContainerItemRow>;
  readonly sort: ContainerItemSort;
  readonly totalCount: number;
}
