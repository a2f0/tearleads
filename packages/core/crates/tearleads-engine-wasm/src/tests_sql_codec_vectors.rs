//! Golden vectors shared with `packages/core/src/engine-wasm/engineWasmFrameVectors.test.ts`:
//! the engine codec (`sql_codec.rs`) and the Rust test-host codec
//! (`sql_codec_host.rs`) must agree with the TypeScript host byte for byte.

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::Value;
use tearleads_client::ports::{PortError, SqlQuery, SqlValue};
use tearleads_engine::blobs::BlobError;

use crate::sql_codec::{
    BlobRequest, decode_blob_ack_response, decode_blob_read_response, decode_sql_response,
    encode_blob_request, encode_sql_request,
};
use crate::sql_codec_host::{
    HostBlobReply, HostBlobRequest, decode_blob_request, decode_sql_request, encode_blob_response,
    encode_sql_error_response, encode_sql_ok_response,
};

const VECTORS: &str = include_str!("../testdata/host_frame_vectors.jsonl");

pub(crate) fn unhex(hex: &str) -> Vec<u8> {
    (0..hex.len())
        .step_by(2)
        .map(|i| u8::from_str_radix(&hex[i..i + 2], 16).unwrap())
        .collect()
}

/// The vectors the file marks `expect`: `"valid"` or `"invalid"`.
fn vectors(expect: &str) -> Vec<Value> {
    let lines: Vec<Value> = VECTORS
        .lines()
        .map(|line| serde_json::from_str(line).unwrap())
        .collect();
    assert_eq!(lines[0]["kind"], "meta");
    assert_eq!(lines[0]["version"], 2);
    lines
        .into_iter()
        .filter(|line| line["expect"] == expect)
        .collect()
}

fn text(vector: &Value, field: &str) -> String {
    vector[field].as_str().unwrap().to_owned()
}

fn sql_value(value: &Value) -> SqlValue {
    if value.is_null() {
        SqlValue::Null
    } else if let Some(int) = value.get("i") {
        SqlValue::Integer(int.as_str().unwrap().parse().unwrap())
    } else if let Some(bits) = value.get("r") {
        SqlValue::Real(f64::from_bits(
            u64::from_str_radix(bits.as_str().unwrap(), 16).unwrap(),
        ))
    } else if let Some(text) = value.get("s") {
        SqlValue::Text(text.as_str().unwrap().to_owned())
    } else {
        SqlValue::Blob(unhex(value["b"].as_str().unwrap()))
    }
}

fn sql_values(values: &Value) -> Vec<SqlValue> {
    values.as_array().unwrap().iter().map(sql_value).collect()
}

fn check_sql_request(vector: &Value, frame: &[u8]) {
    let query = SqlQuery {
        sql: text(vector, "sql"),
        bindings: sql_values(&vector["bindings"]),
    };
    assert_eq!(encode_sql_request(&query).unwrap(), frame);
    assert_eq!(decode_sql_request(frame).unwrap(), query);
}

fn check_sql_response(vector: &Value, frame: &[u8]) {
    let decoded = decode_sql_response(frame);
    if let Some(error) = vector.get("error") {
        let message = text(error, "message");
        let expected = match error["status"].as_str().unwrap() {
            "busy" => PortError::Busy(message),
            "io" => PortError::Io(message),
            "unavailable" => PortError::Unavailable(message),
            "invalidInput" => PortError::InvalidInput(message),
            "cryptoFailed" => PortError::CryptoFailed(message),
            "storageFull" => PortError::StorageFull(message),
            other => panic!("unknown status {other}"),
        };
        assert_eq!(encode_sql_error_response(&expected), frame);
        assert_eq!(decoded.unwrap_err(), expected);
        return;
    }
    let result = &vector["result"];
    let columns: Vec<String> = result["columns"]
        .as_array()
        .unwrap()
        .iter()
        .map(|c| c.as_str().unwrap().to_owned())
        .collect();
    let rows: Vec<Vec<SqlValue>> = result["rows"]
        .as_array()
        .unwrap()
        .iter()
        .map(sql_values)
        .collect();
    let rows_affected: u64 = result["rowsAffected"].as_str().unwrap().parse().unwrap();
    assert_eq!(
        encode_sql_ok_response(&columns, &rows, rows_affected).unwrap(),
        frame
    );
    let decoded = decoded.unwrap();
    assert_eq!(decoded.rows_affected, rows_affected);
    assert_eq!(decoded.rows.len(), rows.len());
    for (decoded_row, row) in decoded.rows.iter().zip(&rows) {
        // A repeated column name keeps its last cell, as the row map always has.
        for column in &columns {
            let last = columns.iter().rposition(|c| c == column).unwrap();
            assert_eq!(decoded_row.columns.get(column), Some(&row[last]));
        }
    }
}

fn check_blob_request(vector: &Value, frame: &[u8]) {
    let key = text(vector, "key");
    let data = vector.get("data").map(|d| unhex(d.as_str().unwrap()));
    let (request, decoded) = match vector["op"].as_str().unwrap() {
        "read" => (BlobRequest::Read, HostBlobRequest::Read(key.clone())),
        "delete" => (BlobRequest::Delete, HostBlobRequest::Delete(key.clone())),
        "write" => (
            BlobRequest::Write(data.as_deref().unwrap()),
            HostBlobRequest::Write(key.clone(), data.clone().unwrap()),
        ),
        other => panic!("unknown op {other}"),
    };
    assert_eq!(encode_blob_request(request, &key).unwrap(), frame);
    assert_eq!(decode_blob_request(frame).unwrap(), decoded);
}

fn check_blob_response(vector: &Value, frame: &[u8]) {
    let read = decode_blob_read_response(frame);
    let ack = decode_blob_ack_response(frame);
    let reply = match vector["reply"].as_str().unwrap() {
        "ok" => {
            assert!(matches!(read, Err(BlobError::Io(m)) if m.starts_with("malformed")));
            assert_eq!(ack, Ok(()));
            HostBlobReply::Done
        }
        "notFound" => {
            assert_eq!(read, Ok(None));
            assert!(matches!(ack, Err(BlobError::Io(m)) if m.starts_with("malformed")));
            HostBlobReply::NotFound
        }
        "data" => {
            let data = unhex(vector["data"].as_str().unwrap());
            assert_eq!(read, Ok(Some(data.clone())));
            assert!(matches!(ack, Err(BlobError::Io(m)) if m.starts_with("malformed")));
            HostBlobReply::Data(data)
        }
        "error" => {
            let message = text(vector, "message");
            assert_eq!(read, Err(BlobError::Io(message.clone())));
            assert_eq!(ack, Err(BlobError::Io(message.clone())));
            HostBlobReply::Failed(message)
        }
        "storageFull" => {
            let message = text(vector, "message");
            assert_eq!(read, Err(BlobError::StorageFull(message.clone())));
            assert_eq!(ack, Err(BlobError::StorageFull(message.clone())));
            HostBlobReply::StorageFull(message)
        }
        other => panic!("unknown reply {other}"),
    };
    assert_eq!(encode_blob_response(&reply), frame);
}

#[test]
fn golden_vectors_encode_and_decode_identically_on_both_sides() {
    let valid = vectors("valid");
    assert!(valid.len() >= 30);
    for vector in &valid {
        let frame = unhex(vector["hex"].as_str().unwrap());
        match vector["kind"].as_str().unwrap() {
            "sqlRequest" => check_sql_request(vector, &frame),
            "sqlResponse" => check_sql_response(vector, &frame),
            "blobRequest" => check_blob_request(vector, &frame),
            "blobResponse" => check_blob_response(vector, &frame),
            other => panic!("unknown vector kind {other}"),
        }
    }
}

fn assert_rejected(kind: &str, name: &str, frame: &[u8]) {
    match kind {
        "sqlRequest" => assert!(decode_sql_request(frame).is_err(), "{name}"),
        "sqlResponse" => assert!(
            matches!(
                decode_sql_response(frame),
                Err(PortError::Io(m)) if m.starts_with("malformed host SQL response frame: ")
            ),
            "{name}"
        ),
        "blobRequest" => assert!(decode_blob_request(frame).is_err(), "{name}"),
        "blobResponse" => {
            for decoded in [
                decode_blob_read_response(frame).map(|_| ()),
                decode_blob_ack_response(frame),
            ] {
                assert!(
                    matches!(
                        decoded,
                        Err(BlobError::Io(m))
                            if m.starts_with("malformed host blob response frame: ")
                    ),
                    "{name}"
                );
            }
        }
        other => panic!("unknown vector kind {other}"),
    }
}

#[test]
fn golden_invalid_frames_are_rejected_as_malformed() {
    let invalid = vectors("invalid");
    assert!(invalid.len() >= 50);
    for vector in &invalid {
        assert_rejected(
            vector["kind"].as_str().unwrap(),
            vector["name"].as_str().unwrap(),
            &unhex(vector["hex"].as_str().unwrap()),
        );
    }
}

/// The rule in the vector file: every strict prefix of a valid frame, the
/// frame with a trailing byte, and the frame under another version are
/// invalid unless the result is itself a valid vector of the same kind.
#[test]
fn frames_derived_from_valid_vectors_are_rejected_as_malformed() {
    let known: Vec<(String, Vec<u8>)> = vectors("valid")
        .iter()
        .map(|v| (text(v, "kind"), unhex(v["hex"].as_str().unwrap())))
        .collect();
    let mut checked = 0;
    for (kind, frame) in &known {
        let mut derived: Vec<Vec<u8>> = (0..frame.len()).map(|len| frame[..len].to_vec()).collect();
        derived.push([frame.as_slice(), &[0]].concat());
        for version in [0, 1, 3, 255] {
            let mut other = frame.clone();
            other[0] = version;
            derived.push(other);
        }
        for candidate in derived {
            if known.iter().any(|(k, f)| k == kind && *f == candidate) {
                continue;
            }
            assert_rejected(
                kind,
                &format!("{kind} derived {candidate:02x?}"),
                &candidate,
            );
            checked += 1;
        }
    }
    assert!(checked >= 1000, "{checked}");
}
