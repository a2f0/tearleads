import { BinaryReader, WireType } from "@bufbuild/protobuf/wire";
import { unwrapRpcResponsePayload } from "../rpc";
import { encodeRpcRequestWire } from "../rpcWire";
import type { CoreWasmTransport } from "../transport";
import {
  type EngineSliceRevisionEntry,
  isEngineSliceId,
} from "./engineSliceTypes";

const LIST_SLICE_REVISIONS =
  "tearleads.engine.v1.EngineSliceService/ListSliceRevisions";

/** `SliceRevisionEntry { string slice = 1; uint64 revision = 2; }`. */
function readEntry(bytes: Uint8Array): EngineSliceRevisionEntry {
  const reader = new BinaryReader(bytes);
  let slice = "";
  let revision = 0;
  while (reader.pos < reader.len) {
    const [fieldNo, wireType] = reader.tag();
    if (fieldNo === 1 && wireType === WireType.LengthDelimited) {
      slice = reader.string();
    } else if (fieldNo === 2 && wireType === WireType.Varint) {
      revision = Number(reader.uint64());
    } else {
      reader.skip(wireType, fieldNo);
    }
  }
  if (!isEngineSliceId(slice)) {
    throw new Error(`Invalid engine slice id: ${slice}`);
  }
  return { revision, slice };
}

/**
 * Calls `ListSliceRevisions` and reads its answer, `repeated
 * SliceRevisionEntry revisions = 1`, straight off the wire.
 *
 * The generated client for this call sits in the same file as every slice
 * snapshot message, so using it loads the container, document, query, and
 * organization descriptors too. A host that only compares revisions, as the
 * browser engine worker does around each sync callback, reads the two fields
 * here instead. `engineWasmWorkerHost.test.ts` holds it to the generated
 * client's answer.
 */
export function listSliceRevisionsOverWire(
  transport: CoreWasmTransport,
): ReadonlyArray<EngineSliceRevisionEntry> {
  const request = encodeRpcRequestWire(LIST_SLICE_REVISIONS, new Uint8Array(0));
  let response: Uint8Array | undefined;
  try {
    response = transport.dispatch(request);
    const reader = new BinaryReader(
      unwrapRpcResponsePayload(LIST_SLICE_REVISIONS, response),
    );
    const revisions: EngineSliceRevisionEntry[] = [];
    while (reader.pos < reader.len) {
      const [fieldNo, wireType] = reader.tag();
      if (fieldNo === 1 && wireType === WireType.LengthDelimited) {
        revisions.push(readEntry(reader.bytes()));
      } else {
        reader.skip(wireType, fieldNo);
      }
    }
    return revisions;
  } finally {
    request.fill(0);
    response?.fill(0);
  }
}
