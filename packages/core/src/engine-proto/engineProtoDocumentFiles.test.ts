import { describe, expect, test } from "bun:test";
import { create } from "@bufbuild/protobuf";
import { captureCoreErrorCode } from "../engine-wasm/engineWasm.testUtils";
import { ErrorCode } from "../generated/tearleads/core/v1/rpc_pb";
import {
  CheckedDocumentFileSchema,
  DocumentFileState,
} from "../generated/tearleads/engine/v1/documents_pb";
import { mapCheckedDocumentFile } from "./engineProtoDocumentMappers";
import { buildApplyDocumentSessionEditRequest } from "./engineProtoSessionMappers";

const checked = (state: DocumentFileState, storageKey?: string) =>
  mapCheckedDocumentFile(
    create(CheckedDocumentFileSchema, {
      slotId: "slot",
      state,
      ...(storageKey === undefined ? {} : { storageKey }),
    }),
  );

describe("the files of a document over Protobuf", () => {
  test("a checked file has one of four states", () => {
    expect(checked(DocumentFileState.HELD, "blob-1")).toEqual({
      slotId: "slot",
      state: "held",
      storageKey: "blob-1",
    });
    expect(checked(DocumentFileState.LOST)).toEqual({
      slotId: "slot",
      state: "lost",
    });
    expect(checked(DocumentFileState.NOT_YET_HERE)).toEqual({
      slotId: "slot",
      state: "not-yet-here",
    });
    expect(checked(DocumentFileState.UNREADABLE)).toEqual({
      slotId: "slot",
      state: "unreadable",
    });
  });

  test("any other answer is an error", () => {
    for (const bad of [
      () => checked(DocumentFileState.UNSPECIFIED),
      () => checked(DocumentFileState.HELD),
    ]) {
      expect(captureCoreErrorCode(bad)).toBe(ErrorCode.INTERNAL);
    }
  });

  test("an edit brings the bytes of its file and nothing that they tell", () => {
    const data = new TextEncoder().encode("a file");
    const { operation } = buildApplyDocumentSessionEditRequest({
      edit: {
        attachment: { data, mimeType: null, name: "a.txt", slotId: "slot" },
        kind: "replaceAttachment",
      },
      localId: "note",
    });
    expect(operation).toMatchObject({
      case: "editOperation",
      value: {
        edit: {
          edit: {
            case: "replaceAttachment",
            value: { attachment: { data, name: "a.txt", slotId: "slot" } },
          },
        },
      },
    });
  });
});
