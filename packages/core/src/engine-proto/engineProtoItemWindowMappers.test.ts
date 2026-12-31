import { expect, test } from "bun:test";
import { create } from "@bufbuild/protobuf";
import { DocumentSummarySchema } from "../generated/tearleads/engine/v1/documents_pb";
import {
  ItemSyncStateSchema,
  ListItemWindowResponseSchema,
  WindowItemSchema,
} from "../generated/tearleads/engine/v1/item_window_pb";
import { mapListItemWindowResponse } from "./engineProtoItemWindowMappers";

test("mapListItemWindowResponse preserves refusal category and defaults absent category to null", () => {
  const response = create(ListItemWindowResponseSchema, {
    items: [
      create(WindowItemSchema, {
        item: {
          case: "document",
          value: create(DocumentSummarySchema, {
            localId: "doc-refused",
            title: "Refused",
          }),
        },
        syncState: create(ItemSyncStateSchema, {
          blocked: true,
          category: "limit-exceeded",
          lastError: "Too large",
          pendingUpdateCount: 2n,
          refusalCode: "request_too_large",
        }),
      }),
      create(WindowItemSchema, {
        item: {
          case: "document",
          value: create(DocumentSummarySchema, {
            localId: "doc-quiet",
            title: "Quiet",
          }),
        },
        syncState: create(ItemSyncStateSchema, {}),
      }),
    ],
    totalCount: 2n,
  });

  const mapped = mapListItemWindowResponse(response);
  expect(mapped.totalCount).toBe(2);
  expect(mapped.items.map((item) => item.syncState)).toEqual([
    {
      blocked: true,
      category: "limit-exceeded",
      hasPendingIntent: false,
      lastError: "Too large",
      localOnly: false,
      pendingAttachmentBytes: 0,
      pendingAttachmentCount: 0,
      pendingUpdateCount: 2,
      refusalCode: "request_too_large",
    },
    {
      blocked: false,
      category: null,
      hasPendingIntent: false,
      lastError: null,
      localOnly: false,
      pendingAttachmentBytes: 0,
      pendingAttachmentCount: 0,
      pendingUpdateCount: 0,
      refusalCode: null,
    },
  ]);
});
