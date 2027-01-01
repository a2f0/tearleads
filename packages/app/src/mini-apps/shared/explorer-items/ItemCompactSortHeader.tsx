import type {
  ContainerItemSort,
  ContainerItemSortKey,
} from "@tearleads/client-sdk";
import {
  MiniAppCompactSortMenu,
  orderSortKeys,
} from "../../../components/mini-app/MiniAppTable";
import { SHARED_ITEM_LABELS } from "./itemLabels";

const COMPACT_SORT_LABELS: Readonly<Record<ContainerItemSortKey, string>> = {
  created: SHARED_ITEM_LABELS.dateCreatedColumn,
  modified: SHARED_ITEM_LABELS.dateModifiedColumnCompact,
  name: SHARED_ITEM_LABELS.itemNameColumn,
  type: SHARED_ITEM_LABELS.itemTypeColumn,
};

const COMPACT_SORT_KEYS = orderSortKeys<ContainerItemSortKey>()(
  "name",
  "type",
  "created",
  "modified",
);

export function ItemCompactSortHeader(params: {
  onSort: (key: ContainerItemSortKey) => void;
  sort: ContainerItemSort;
}) {
  return (
    <MiniAppCompactSortMenu
      keys={COMPACT_SORT_KEYS}
      labels={COMPACT_SORT_LABELS}
      leadingLabel={SHARED_ITEM_LABELS.itemNameColumn}
      onSort={params.onSort}
      sort={params.sort}
      sortLabels={{
        ascending: SHARED_ITEM_LABELS.columnSortedAscending,
        descending: SHARED_ITEM_LABELS.columnSortedDescending,
        menu: SHARED_ITEM_LABELS.itemSortMenuLabel,
        reverse: SHARED_ITEM_LABELS.itemSortReverseAction,
      }}
    />
  );
}
