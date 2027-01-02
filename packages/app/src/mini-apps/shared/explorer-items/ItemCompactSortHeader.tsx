import type { ContainerItemSortKey } from "@tearleads/client-sdk";
import {
  miniAppCompactSortHeader,
  orderSortKeys,
} from "../../../components/mini-app/MiniAppTable";
import { SHARED_ITEM_LABELS } from "./itemLabels";

export const ItemCompactSortHeader =
  miniAppCompactSortHeader<ContainerItemSortKey>({
    keys: orderSortKeys<ContainerItemSortKey>()(
      "name",
      "type",
      "created",
      "modified",
    ),
    labels: {
      created: SHARED_ITEM_LABELS.dateCreatedColumn,
      modified: SHARED_ITEM_LABELS.dateModifiedColumnCompact,
      name: SHARED_ITEM_LABELS.itemNameColumn,
      type: SHARED_ITEM_LABELS.itemTypeColumn,
    },
    leadingLabel: SHARED_ITEM_LABELS.itemNameColumn,
    sortLabels: {
      ascending: SHARED_ITEM_LABELS.columnSortedAscending,
      descending: SHARED_ITEM_LABELS.columnSortedDescending,
      menu: SHARED_ITEM_LABELS.itemSortMenuLabel,
      reverse: SHARED_ITEM_LABELS.itemSortReverseAction,
    },
  });
