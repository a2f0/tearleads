import {
  BLOB_OP,
  BLOB_STATUS,
  FrameReader,
  FrameWriter,
  SQL_STATUS,
  SQL_TAG,
} from "./engineWasmFrame";

/**
 * The engine side of the host frame codec, for tests: what
 * `crates/tearleads-engine-wasm/src/sql_codec.rs` does in Rust. Both are held
 * to `testdata/host_frame_vectors.jsonl`.
 */
export type FrameSqlValue =
  | null
  | { readonly t: "i"; readonly v: bigint }
  | { readonly t: "r"; readonly v: number }
  | { readonly t: "s"; readonly v: string }
  | { readonly t: "b"; readonly v: Uint8Array };

export type FrameSqlResponse =
  | {
      readonly ok: true;
      readonly columns: string[];
      readonly rows: FrameSqlValue[][];
      readonly rowsAffected: bigint;
    }
  | { readonly ok: false; readonly status: number; readonly message: string };

export type FrameBlobResponse =
  | { readonly reply: "ok" | "notFound" }
  | { readonly reply: "data"; readonly data: Uint8Array }
  | { readonly reply: "error"; readonly message: string }
  | { readonly reply: "storageFull"; readonly message: string };

export function hexToBytes(hex: string): Uint8Array {
  return Uint8Array.from(hex.match(/../g) ?? [], (pair) => parseInt(pair, 16));
}

export function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join(
    "",
  );
}

function writeValue(writer: FrameWriter, value: FrameSqlValue): void {
  if (value === null) {
    writer.u8(SQL_TAG.null);
  } else if (value.t === "i") {
    writer.u8(SQL_TAG.integer);
    writer.i64(value.v);
  } else if (value.t === "r") {
    writer.u8(SQL_TAG.real);
    writer.f64(value.v);
  } else if (value.t === "s") {
    writer.u8(SQL_TAG.text);
    writer.text(value.v);
  } else {
    writer.u8(SQL_TAG.blob);
    writer.bytes(value.v);
  }
}

export function encodeSqlRequestFrame(
  sql: string,
  bindings: ReadonlyArray<FrameSqlValue> = [],
): Uint8Array {
  return FrameWriter.build(64, (writer) => {
    writer.text(sql);
    writer.u32(bindings.length);
    for (const binding of bindings) {
      writeValue(writer, binding);
    }
  });
}

function readValue(reader: FrameReader): FrameSqlValue {
  const tag = reader.u8();
  switch (tag) {
    case SQL_TAG.null:
      return null;
    case SQL_TAG.integer:
      return { t: "i", v: reader.i64() };
    case SQL_TAG.real:
      return { t: "r", v: reader.f64() };
    case SQL_TAG.text:
      return { t: "s", v: reader.text() };
    case SQL_TAG.blob:
      return { t: "b", v: reader.bytes().slice() };
    default:
      throw new Error(`unknown SQL value tag ${tag}`);
  }
}

export function decodeSqlResponseFrame(frame: Uint8Array): FrameSqlResponse {
  const reader = new FrameReader(frame);
  const status = reader.u8();
  if (status !== SQL_STATUS.ok) {
    if (status > SQL_STATUS.storageFull) {
      throw new Error("unknown SQL response status");
    }
    const message = reader.text();
    reader.finish();
    return { message, ok: false, status };
  }
  const rowsAffected = reader.u64();
  const columnCount = reader.u32();
  if (columnCount > reader.remaining / 4) {
    throw new Error("frame column count exceeds frame size");
  }
  const columns: string[] = [];
  for (let i = 0; i < columnCount; i += 1) {
    columns.push(reader.text());
  }
  const rowCount = reader.u32();
  if (columnCount === 0 && rowCount !== 0) {
    throw new Error("frame has rows without columns");
  }
  if (rowCount * columnCount > reader.remaining) {
    throw new Error("frame cell count exceeds frame size");
  }
  const rows: FrameSqlValue[][] = [];
  for (let i = 0; i < rowCount; i += 1) {
    rows.push(columns.map(() => readValue(reader)));
  }
  reader.finish();
  return { columns, ok: true, rows, rowsAffected };
}

export function encodeBlobRequestFrame(
  op: keyof typeof BLOB_OP,
  key: string,
  data?: Uint8Array,
): Uint8Array {
  return FrameWriter.build(16, (writer) => {
    writer.u8(BLOB_OP[op]);
    writer.text(key);
    if (data !== undefined) {
      writer.bytes(data);
    }
  });
}

export function decodeBlobResponseFrame(frame: Uint8Array): FrameBlobResponse {
  const reader = new FrameReader(frame);
  const status = reader.u8();
  let response: FrameBlobResponse;
  if (status === BLOB_STATUS.ok) {
    response = { reply: "ok" };
  } else if (status === BLOB_STATUS.notFound) {
    response = { reply: "notFound" };
  } else if (status === BLOB_STATUS.data) {
    response = { data: reader.bytes().slice(), reply: "data" };
  } else if (status === BLOB_STATUS.error) {
    response = { message: reader.text(), reply: "error" };
  } else if (status === BLOB_STATUS.storageFull) {
    response = { message: reader.text(), reply: "storageFull" };
  } else {
    throw new Error("unknown blob response status");
  }
  reader.finish();
  return response;
}
