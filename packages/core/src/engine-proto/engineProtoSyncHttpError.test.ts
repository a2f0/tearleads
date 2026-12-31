import { expect, test } from "bun:test";
import { create, fromBinary, toBinary } from "@bufbuild/protobuf";
import {
  RpcRequestSchema,
  RpcResponseSchema,
} from "../generated/tearleads/core/v1/rpc_pb";
import {
  SyncDeliverHttpErrorRequestSchema,
  SyncDeliverHttpErrorResponseSchema,
} from "../generated/tearleads/engine/v1/sync_pb";
import {
  RealtimeState,
  SessionStanding,
  SyncLifecycle,
} from "../generated/tearleads/engine/v1/sync_types_pb";
import {
  createAsyncEngineProtoClients,
  createEngineProtoClients,
} from "./engineProtoClients";
import {
  createAsyncSyncProtoMethods,
  createSyncProtoMethods,
} from "./engineProtoSyncMethods";

const PEER_SEED = "http-error-seed";

/** Answers every request with an active status and records its fields. */
function createRecordingDispatch() {
  const sent: Array<{
    readonly message: string;
    readonly requestId: bigint;
    readonly responseRejected: boolean;
  }> = [];
  const dispatch = (bytes: Uint8Array): Uint8Array => {
    const { payload } = fromBinary(RpcRequestSchema, bytes);
    const { message, requestId, responseRejected } = fromBinary(
      SyncDeliverHttpErrorRequestSchema,
      payload,
    );
    sent.push({ message, requestId, responseRejected });
    const response = create(SyncDeliverHttpErrorResponseSchema, {
      status: {
        lifecycle: SyncLifecycle.ACTIVE,
        realtimeState: RealtimeState.DISCONNECTED,
        sessionStanding: SessionStanding.USABLE,
      },
    });
    return toBinary(
      RpcResponseSchema,
      create(RpcResponseSchema, {
        result: {
          case: "payload",
          value: toBinary(SyncDeliverHttpErrorResponseSchema, response),
        },
      }),
    );
  };
  return { dispatch, sent };
}

const EXPECTED = [
  { message: "Failed to fetch", requestId: 7n, responseRejected: false },
  { message: "body too large", requestId: 8n, responseRejected: true },
];

test("sync host reports whether the host rejected a response", () => {
  const { dispatch, sent } = createRecordingDispatch();
  const methods = createSyncProtoMethods(
    createEngineProtoClients({ coreVersion: () => "0.1.0", dispatch }),
    PEER_SEED,
  );
  methods.syncDeliverHttpError(7, "Failed to fetch");
  methods.syncDeliverHttpError(8, "body too large", true);
  expect(sent).toEqual(EXPECTED);
});

test("async host reports whether the host rejected a response", async () => {
  const { dispatch, sent } = createRecordingDispatch();
  const methods = createAsyncSyncProtoMethods(
    createAsyncEngineProtoClients({
      dispatch: async (bytes) => dispatch(bytes),
    }),
    PEER_SEED,
  );
  await methods.syncDeliverHttpError(7, "Failed to fetch");
  await methods.syncDeliverHttpError(8, "body too large", true);
  expect(sent).toEqual(EXPECTED);
});
