import { create, fromBinary, mergeFromBinary } from "@bufbuild/protobuf";
import { BinaryReader, WireType } from "@bufbuild/protobuf/wire";
import { mapProtoSyncStatus } from "../engine-proto/engineProtoSyncTypes";
import type { EngineWasmSyncStatus } from "../engine-wasm/engineWasmSyncTypes";
import { RpcResponseSchema } from "../generated/tearleads/core/v1/rpc_pb";
import { SyncStatusSchema } from "../generated/tearleads/engine/v1/sync_types_pb";
import { detachBytesFields } from "../rpc";
import { tryUnwrapRpcPayload } from "../rpcWire";

const READ_OPTIONS = { readUnknownFields: false } as const;

function unwrapSuccessPayload(
  responseBytes: Uint8Array,
): Uint8Array | undefined {
  const fastPayload = tryUnwrapRpcPayload(responseBytes);
  if (fastPayload !== undefined) {
    return fastPayload;
  }
  const response = fromBinary(RpcResponseSchema, responseBytes, READ_OPTIONS);
  return response.result.case === "payload" ? response.result.value : undefined;
}

/**
 * Reads the `tearleads.engine.v1.SyncStatus` that an encoded `RpcResponse`
 * carries in field `fieldNumber` of its payload message, without decoding the
 * rest of that message. Returns `null` for an error response, and for a
 * payload that has no such field.
 *
 * A host that runs sync effects beside the engine uses this to act on the
 * status of a call that another thread encoded and will decode. Every `bytes`
 * field of the result is a copy, so the caller may transfer or zero
 * `responseBytes` afterwards.
 */
export function readRpcResponseSyncStatus(
  responseBytes: Uint8Array,
  fieldNumber: number,
): EngineWasmSyncStatus | null {
  const payload = unwrapSuccessPayload(responseBytes);
  if (payload === undefined) {
    return null;
  }
  const reader = new BinaryReader(payload);
  const status = create(SyncStatusSchema);
  let found = false;
  while (reader.pos < reader.len) {
    const [fieldNo, wireType] = reader.tag();
    if (fieldNo === fieldNumber && wireType === WireType.LengthDelimited) {
      // Protobuf merges a message field that appears more than once.
      mergeFromBinary(SyncStatusSchema, status, reader.bytes(), READ_OPTIONS);
      found = true;
    } else {
      reader.skip(wireType, fieldNo);
    }
  }
  if (!found) {
    return null;
  }
  detachBytesFields(status);
  return mapProtoSyncStatus(status);
}

/**
 * Decodes raw binary `tearleads.engine.v1.SyncStatus` bytes pushed by the
 * native Rust sync driver (`tearleads_native_engine_poll_events`) into the
 * public {@link EngineWasmSyncStatus} shape with detached byte fields.
 */
export function decodeEngineSyncStatusProto(
  bytes: Uint8Array,
): EngineWasmSyncStatus {
  const status = fromBinary(SyncStatusSchema, bytes, READ_OPTIONS);
  detachBytesFields(status);
  return mapProtoSyncStatus(status);
}
