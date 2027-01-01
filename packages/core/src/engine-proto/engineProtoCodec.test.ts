import { describe, expect, test } from "bun:test";
import { create } from "@bufbuild/protobuf";
import { ErrorCode } from "../generated/tearleads/core/v1/rpc_pb";
import {
  DeleteContainerResponseSchema,
  PurgeContainerResponseSchema,
} from "../generated/tearleads/engine/v1/containers_pb";
import { PurgeDocumentResponseSchema } from "../generated/tearleads/engine/v1/documents_pb";
import { OrgDeviceDocumentUsageCategory } from "../generated/tearleads/engine/v1/org_pb";
import { GetSliceSnapshotResponseSchema } from "../generated/tearleads/engine/v1/slices_pb";
import {
  RealtimeState,
  RemoteWorkflowKind,
  SyncLifecycle,
  SyncStatusSchema,
} from "../generated/tearleads/engine/v1/sync_types_pb";
import { captureCoreError } from "../rpcTransport.testUtils";
import {
  copyOptStringFields,
  createEnumDecoder,
  createEnumEncoder,
  createOptionalEnumEncoder,
  optStrings,
  optWfStrings,
} from "./engineProtoCodec";
import {
  mapDeleteContainerResponse,
  mapPurgeContainerResponse,
} from "./engineProtoContainerMappers";
import { mapPurgeDocumentResponse } from "./engineProtoDocumentMappers";
import { decodeUsageCategory } from "./engineProtoOrgJournalMappers";
import { mapGetSliceSnapshotResponse } from "./engineProtoSliceMappers";
import {
  mapLocalOrRemoteOutcome,
  mapRealtimeState,
  mapRemoteWorkflowKind,
  mapSyncLifecycle,
} from "./engineProtoSyncTypes";

describe("engineProtoCodec", () => {
  test("createEnumDecoder maps known entries and rejects unknown or prototype keys", () => {
    const decode = createEnumDecoder<number, "a" | "b">("sample enum", {
      1: "a",
      2: "b",
    });

    expect(decode(1)).toBe("a");
    expect(decode(2)).toBe("b");
    expect(() => decode(99)).toThrow("Invalid sample enum: 99");
    expect(() => Reflect.apply(decode, undefined, ["toString"])).toThrow(
      "Invalid sample enum: toString",
    );
  });

  test("createEnumEncoder and createOptionalEnumEncoder enforce INVALID_ARGUMENT and ignore prototype keys", () => {
    const encode = createEnumEncoder<"alpha" | "beta", number>(
      "unsupported kind",
      { alpha: 1, beta: 2 },
    );
    const encodeOpt = createOptionalEnumEncoder<"alpha" | "beta", number>(
      "unknown mode",
      0,
      { alpha: 1, beta: 2 },
    );

    expect(encode("alpha")).toBe(1);
    expect(encodeOpt(undefined)).toBe(0);
    expect(encodeOpt("beta")).toBe(2);

    for (const bad of ["gamma", "constructor", "toString", "__proto__"]) {
      for (const [fn, prefix] of [
        [encode, "unsupported kind"],
        [encodeOpt, "unknown mode"],
      ] as const) {
        const error = captureCoreError(() =>
          Reflect.apply(fn, undefined, [bad]),
        );
        expect(error.code).toBe(ErrorCode.INVALID_ARGUMENT);
        expect(error.message).toBe(`${prefix} '${bad}'`);
      }
    }
  });

  test("copyOptStringFields omits nullish values and preserves key presence", () => {
    const target: { a?: string; b?: string; c?: string } = {};
    copyOptStringFields(target, { a: "ok", b: null, c: undefined }, [
      "a",
      "b",
      "c",
    ]);
    expect(target).toEqual({ a: "ok" });
    expect("b" in target).toBe(false);
    expect("c" in target).toBe(false);

    const empty: { a?: string } = {};
    copyOptStringFields(empty, undefined, ["a"]);
    expect(empty).toEqual({});
  });

  test("optStrings returns the strings that are there", () => {
    const fields = optStrings({ a: "", b: null, c: undefined, d: "kept" }, [
      "a",
      "b",
      "c",
      "d",
    ]);
    expect(fields).toEqual({ a: "", d: "kept" });
    expect(Object.keys(fields)).toEqual(["a", "d"]);
    expect(optStrings(undefined, ["a"])).toEqual({});
  });

  test("optWfStrings validates UTF-16 well-formedness in key order", () => {
    const fields = optWfStrings({ first: "hello", second: undefined }, [
      "first",
      "second",
    ]);
    expect(fields).toEqual({ first: "hello" });
    expect(Object.keys(fields)).toEqual(["first"]);
    expect(optWfStrings(undefined, ["first"])).toEqual({});

    expect(() =>
      optWfStrings({ first: "\uD800", second: "\uD800" }, ["first", "second"]),
    ).toThrow("first");
  });

  test("mapLocalOrRemoteOutcome handles local, remote, and missing outcomes", () => {
    expect(
      mapLocalOrRemoteOutcome(
        { case: "local", value: { count: 3 } },
        "testOp",
        (v) => ({ doubled: v.count * 2 }),
      ),
    ).toEqual({ doubled: 6, mode: "local" });

    const remoteStatus = create(SyncStatusSchema, {
      lifecycle: SyncLifecycle.ACTIVE,
      realtimeState: RealtimeState.ACKNOWLEDGED,
      sessionStanding: 1,
    });
    const remote = mapLocalOrRemoteOutcome(
      { case: "remoteSyncStatus", value: remoteStatus },
      "testOp",
      () => ({ unused: true }),
    );
    expect(remote.mode).toBe("remote");

    expect(() =>
      mapLocalOrRemoteOutcome({ case: undefined }, "testOp", () => ({})),
    ).toThrow("Missing outcome in testOp response");
  });

  test("refactored mapper error messages remain identical on invalid proto inputs", () => {
    expect(() => mapSyncLifecycle(SyncLifecycle.UNSPECIFIED)).toThrow(
      "Invalid proto sync lifecycle: 0",
    );
    expect(() => mapRealtimeState(RealtimeState.UNSPECIFIED)).toThrow(
      "Invalid proto realtime state: 0",
    );
    expect(() => mapRemoteWorkflowKind(RemoteWorkflowKind.UNSPECIFIED)).toThrow(
      "Invalid proto remote workflow kind: 0",
    );
    expect(() =>
      decodeUsageCategory(OrgDeviceDocumentUsageCategory.UNSPECIFIED),
    ).toThrow("Invalid org usage category: 0");

    expect(() =>
      mapDeleteContainerResponse(create(DeleteContainerResponseSchema, {})),
    ).toThrow("Missing outcome in deleteContainer response");
    expect(() =>
      mapPurgeContainerResponse(
        create(PurgeContainerResponseSchema, {}),
        "emptyTrash",
      ),
    ).toThrow("Missing outcome in emptyTrash response");
    expect(() =>
      mapPurgeDocumentResponse(create(PurgeDocumentResponseSchema, {})),
    ).toThrow("Missing outcome in purgeDocument response");

    expect(() =>
      mapGetSliceSnapshotResponse(
        "calendar",
        create(GetSliceSnapshotResponseSchema, { slice: "contacts" }),
      ),
    ).toThrow("Slice snapshot mismatch: expected 'calendar', got 'contacts'");
    expect(() =>
      mapGetSliceSnapshotResponse(
        "document-history",
        create(GetSliceSnapshotResponseSchema, { slice: "document-history" }),
      ),
    ).toThrow("GetSliceSnapshot missing documentHistory state");
  });
});
