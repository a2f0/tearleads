import { describe, expect, test } from "bun:test";
import { pbBytes, pbStr } from "../../engine/engineProtoWire.testUtils";
import {
  coLocatedRustRawRpcRule,
  readCanonicalRpcRequestMethod,
} from "./coLocatedRustRawRpcPolicy";

const SYNC = "tearleads.engine.v1.EngineSyncService/";
const SYSTEM = "tearleads.engine.v1.EngineSystemService/";
const SAVE = "tearleads.engine.v1.EngineDocumentService/SaveDocument";

function frame(...fields: number[][]): Uint8Array {
  return new Uint8Array(fields.flat());
}

const ENGINE = "tearleads.engine.v1.";
const BILLING = "tearleads.engine.billing.v1.EngineBillingService/";

/** The rule of each method, written `kind` or `kind:statusField`. */
function rulesOf(methods: ReadonlyArray<string>): Record<string, string> {
  return Object.fromEntries(
    methods.map((method) => {
      const rule = coLocatedRustRawRpcRule(method);
      return [
        method,
        rule.kind === "applyStatus"
          ? `${rule.kind}:${rule.statusField}`
          : rule.kind,
      ];
    }),
  );
}

function allRuled(
  kind: string,
  prefix: string,
  names: ReadonlyArray<string>,
): Record<string, string> {
  return Object.fromEntries(names.map((name) => [`${prefix}${name}`, kind]));
}

describe("coLocatedRustRawRpcRule", () => {
  test("keeps the engine lifecycle and the sync runtime with the worker", () => {
    const owned = {
      ...allRuled("refuse", SYSTEM, ["InstallBlobKey", "ClearSession"]),
      ...allRuled("refuse", SYNC, [
        "SyncInit",
        "SyncSetSession",
        "SyncInstallCredentials",
        "SyncRequestCrawl",
        "SyncSetOnline",
        "SyncLogout",
        "SyncDeliverHttpResponse",
        "SyncDeliverHttpError",
        "SyncOnWsOpen",
        "SyncOnWsFrame",
        "SyncOnWsClose",
        "SyncOnTimer",
      ]),
    };
    expect(rulesOf(Object.keys(owned))).toEqual(owned);
  });

  test("refuses a method it has no rule for in a service it rules", () => {
    const unknown = {
      ...allRuled("refuse", SYNC, ["SyncAddedLater"]),
      ...allRuled("refuse", SYSTEM, ["AddedLater"]),
      ...allRuled("refuse", `${ENGINE}EngineRemoteWorkflowService/`, [
        "SeedAddedLater",
      ]),
      ...allRuled("refuse", BILLING, ["WorkflowAddedLater"]),
    };
    expect(rulesOf(Object.keys(unknown))).toEqual(unknown);
  });

  test("forwards the calls of every other service", () => {
    const forwarded = {
      ...allRuled("forward", SYSTEM, [
        "GetVersion",
        "MigrateSchema",
        "GetDatabaseCharacteristics",
      ]),
      ...allRuled("forward", SYNC, [
        "GetSyncStatus",
        "SyncRequestDocumentSync",
        "SyncRequestAttachmentSync",
        "ClearRemoteSyncState",
        "UnwrapContainerKeks",
      ]),
      ...allRuled("forward", ENGINE, [
        "EngineDocumentService/SaveDocument",
        "EngineSliceService/GetSliceSnapshot",
        "EngineRemoteWorkflowService/TakeRemoteWorkflowResult",
        "EngineRemoteWorkflowService/SeedVerifyLocal",
        "EngineServiceAddedLater/AnyMethod",
      ]),
      ...allRuled("forward", BILLING, ["ResolveBillingView"]),
    };
    expect(rulesOf(Object.keys(forwarded))).toEqual(forwarded);
  });

  test("names the response field that carries a status to apply", () => {
    const applied = {
      ...allRuled("applyStatus:1", SYNC, [
        "SyncStep",
        "SyncRefreshRootLane",
        "SyncPullDocumentPage",
        "SyncFetchPurgeProof",
        "SyncListDocumentAttachments",
        "SyncQueryContainerProjections",
      ]),
      ...allRuled("applyStatus:1", `${ENGINE}EngineRemoteWorkflowService/`, [
        "RemoteContainerMutation",
        "RemoteAuthWorkflow",
        "RemoteOrgWorkflow",
        "RemoteRootAdmin",
      ]),
      ...allRuled("applyStatus:1", BILLING, [
        "RemoteBillingWorkflow",
        "RemoteRootBillingAdmin",
      ]),
      ...allRuled("applyStatus:2", ENGINE, [
        "EngineContainerService/DeleteContainer",
        "EngineContainerService/PurgeContainer",
        "EngineContainerService/EmptyTrash",
        "EngineDocumentService/PurgeDocument",
      ]),
    };
    expect(rulesOf(Object.keys(applied))).toEqual(applied);
  });

  test("lets only the auth workflow be flagged as signing out", () => {
    const remote = `${ENGINE}EngineRemoteWorkflowService/`;
    const mayFlag = [
      `${SYNC}SyncStep`,
      `${remote}RemoteOrgWorkflow`,
      `${remote}RemoteAuthWorkflow`,
      `${ENGINE}EngineContainerService/DeleteContainer`,
    ].filter((method) => {
      const rule = coLocatedRustRawRpcRule(method);
      return rule.kind === "applyStatus" && rule.maySignOut === true;
    });
    expect(mayFlag).toEqual([`${remote}RemoteAuthWorkflow`]);
  });

  test("gates the local seed calls", () => {
    const seeds = allRuled(
      "localSeed",
      `${ENGINE}EngineRemoteWorkflowService/`,
      ["SeedLocalContinuity", "SeedLocalSyncRefusals"],
    );
    expect(rulesOf(Object.keys(seeds))).toEqual(seeds);
  });
});

describe("readCanonicalRpcRequestMethod", () => {
  test("reads the method of a frame with and without a payload", () => {
    expect(readCanonicalRpcRequestMethod(frame(pbStr(1, SAVE)))).toBe(SAVE);
    expect(
      readCanonicalRpcRequestMethod(
        frame(pbStr(1, SAVE), pbBytes(2, [1, 2, 3])),
      ),
    ).toBe(SAVE);
    expect(
      readCanonicalRpcRequestMethod(frame(pbStr(1, SAVE), pbBytes(2, []))),
    ).toBe(SAVE);
  });

  test("refuses a frame that names a second method, which the engine would run", () => {
    expect(
      readCanonicalRpcRequestMethod(
        frame(pbStr(1, SAVE), pbStr(1, `${SYSTEM}InstallBlobKey`)),
      ),
    ).toBeNull();
    expect(
      readCanonicalRpcRequestMethod(
        frame(
          pbStr(1, SAVE),
          pbBytes(2, [1]),
          pbStr(1, `${SYSTEM}InstallBlobKey`),
        ),
      ),
    ).toBeNull();
  });

  test("refuses frames in any other form", () => {
    expect(readCanonicalRpcRequestMethod(new Uint8Array())).toBeNull();
    // No method, or an empty one.
    expect(readCanonicalRpcRequestMethod(frame(pbBytes(2, [1])))).toBeNull();
    expect(readCanonicalRpcRequestMethod(frame(pbStr(1, "")))).toBeNull();
    // A second payload, and a payload ahead of the method.
    expect(
      readCanonicalRpcRequestMethod(
        frame(pbStr(1, SAVE), pbBytes(2, [1]), pbBytes(2, [2])),
      ),
    ).toBeNull();
    expect(
      readCanonicalRpcRequestMethod(frame(pbBytes(2, [1]), pbStr(1, SAVE))),
    ).toBeNull();
    // An unknown field, a method cut short, and a payload cut short.
    expect(
      readCanonicalRpcRequestMethod(frame(pbStr(1, SAVE), pbStr(3, "x"))),
    ).toBeNull();
    expect(
      readCanonicalRpcRequestMethod(frame(pbStr(1, SAVE)).subarray(0, 12)),
    ).toBeNull();
    expect(
      readCanonicalRpcRequestMethod(frame(pbStr(1, SAVE), [0x12, 5, 1, 2])),
    ).toBeNull();
    // A byte-order mark stays part of the method, as it does in the engine.
    expect(
      readCanonicalRpcRequestMethod(
        frame(
          pbBytes(1, [0xef, 0xbb, 0xbf, ...new TextEncoder().encode(SAVE)]),
        ),
      ),
    ).toBe(`\uFEFF${SAVE}`);
    // A method that is not UTF-8, and a length past 32 bits.
    expect(
      readCanonicalRpcRequestMethod(frame(pbBytes(1, [0xff, 0xfe]))),
    ).toBeNull();
    expect(
      readCanonicalRpcRequestMethod(
        frame([0x0a, 0xff, 0xff, 0xff, 0xff, 0x7f, 0x41]),
      ),
    ).toBeNull();
  });
});
