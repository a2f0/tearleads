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

const IDENTITY = `${ENGINE}EngineIdentityService/`;
const REMOTE = `${ENGINE}EngineRemoteWorkflowService/`;

/** Every rule the worker has, as `[rule, service, methods]`. */
const RULE_TABLE: ReadonlyArray<
  readonly [string, string, ReadonlyArray<string>]
> = [
  // The engine lifecycle and the sync runtime stay with the worker.
  ["refuse", SYSTEM, ["InstallBlobKey", "ClearSession"]],
  [
    "refuse",
    SYNC,
    "SyncInit SyncSetSession SyncInstallCredentials SyncRequestCrawl SyncSetOnline SyncLogout SyncDeliverHttpResponse SyncDeliverHttpError SyncOnWsOpen SyncOnWsFrame SyncOnWsClose SyncOnTimer".split(
      " ",
    ),
  ],
  // A method with no rule, in a service where every call needs one.
  ["refuse", SYNC, ["SyncAddedLater"]],
  ["refuse", SYSTEM, ["AddedLater"]],
  ["refuse", REMOTE, ["SeedAddedLater"]],
  ["refuse", BILLING, ["WorkflowAddedLater"]],
  ["refuse", IDENTITY, ["AddedLater"]],
  // The calls that need no database.
  [
    "withoutDatabase",
    IDENTITY,
    ["CreateIdentity", "DeriveIdentity", "CheckIdentity"],
  ],
  [
    "forward",
    SYSTEM,
    "GetVersion MigrateSchema GetDatabaseCharacteristics".split(" "),
  ],
  [
    "forward",
    SYNC,
    "GetSyncStatus SyncRequestDocumentSync SyncRequestAttachmentSync SyncWantGroupNames ClearRemoteSyncState OpenGroupName".split(
      " ",
    ),
  ],
  ["forward", REMOTE, ["TakeRemoteWorkflowResult", "SeedVerifyLocal"]],
  ["forward", BILLING, ["ResolveBillingView"]],
  // Every other service is forwarded, listed or not.
  [
    "forward",
    ENGINE,
    "EngineDocumentService/SaveDocument EngineSliceService/GetSliceSnapshot EngineServiceAddedLater/AnyMethod".split(
      " ",
    ),
  ],
  // `SyncStatus status = 1` on the response.
  [
    "applyStatus:1",
    SYNC,
    "SyncStep SyncRefreshRootLane SyncPullDocumentPage SyncFetchPurgeProof SyncListDocumentAttachments SyncQueryContainerProjections".split(
      " ",
    ),
  ],
  [
    "applyStatus:1",
    REMOTE,
    "RemoteContainerMutation RemoteAuthWorkflow RemoteOrgWorkflow RemoteRootAdmin".split(
      " ",
    ),
  ],
  [
    "applyStatus:1",
    BILLING,
    ["RemoteBillingWorkflow", "RemoteRootBillingAdmin"],
  ],
  // `SyncStatus remote_sync_status = 2`, set when the engine went remote.
  [
    "applyStatus:2",
    ENGINE,
    "EngineContainerService/DeleteContainer EngineContainerService/PurgeContainer EngineContainerService/EmptyTrash EngineDocumentService/PurgeDocument".split(
      " ",
    ),
  ],
  ["localSeed", REMOTE, ["SeedLocalContinuity", "SeedLocalSyncRefusals"]],
];

describe("coLocatedRustRawRpcRule", () => {
  test("gives each method its rule", () => {
    const expected = Object.fromEntries(
      RULE_TABLE.flatMap(([rule, service, names]) =>
        names.map((name) => [`${service}${name}`, rule]),
      ),
    );
    expect(rulesOf(Object.keys(expected))).toEqual(expected);
  });

  test("lets only the auth workflow be flagged as signing out", () => {
    const mayFlag = [
      `${SYNC}SyncStep`,
      `${REMOTE}RemoteOrgWorkflow`,
      `${REMOTE}RemoteAuthWorkflow`,
      `${ENGINE}EngineContainerService/DeleteContainer`,
    ].filter((method) => {
      const rule = coLocatedRustRawRpcRule(method);
      return rule.kind === "applyStatus" && rule.maySignOut === true;
    });
    expect(mayFlag).toEqual([`${REMOTE}RemoteAuthWorkflow`]);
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
