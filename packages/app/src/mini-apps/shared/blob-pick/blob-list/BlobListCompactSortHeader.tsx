import type { BlobInfoSortKey } from "@tearleads/client-sdk";
import {
  miniAppCompactSortHeader,
  orderSortKeys,
} from "../../../../components/mini-app/MiniAppTable";
import { BLOB_LIST_LABELS } from "./blobListLabels";

// The folded list has one column, so the per-column sort buttons have nowhere
// to live. A select menu carries the same three keys in the summary header.
export const BlobListCompactSortHeader =
  miniAppCompactSortHeader<BlobInfoSortKey>({
    keys: orderSortKeys<BlobInfoSortKey>()("mimeType", "byteLength", "updated"),
    labels: {
      byteLength: BLOB_LIST_LABELS.sizeColumn,
      mimeType: BLOB_LIST_LABELS.mimeTypeColumn,
      updated: BLOB_LIST_LABELS.updatedColumn,
    },
    leadingLabel: BLOB_LIST_LABELS.blobColumn,
    sortLabels: {
      ascending: BLOB_LIST_LABELS.columnSortedAscending,
      descending: BLOB_LIST_LABELS.columnSortedDescending,
      menu: BLOB_LIST_LABELS.sortMenuLabel,
      reverse: BLOB_LIST_LABELS.sortReverseAction,
    },
  });
