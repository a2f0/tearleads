#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

//! Bolero + libFuzzer harnesses for `tearleads-engine-wasm`'s binary
//! `host_sql_exec` and `host_blob_op` frame codec (`sql_codec.rs` /
//! `sql_codec_host.rs`): arbitrary/malformed/truncated frames, roundtrip
//! fidelity, single-allocation exact-capacity framing, and error-path
//! buffer zeroization.

use tearleads_client::ports::{PortError, SqlQuery, SqlValue};
use tearleads_engine_wasm::fuzz_codec::{
    FuzzBlobRequest, FuzzHostBlobReply, FuzzHostBlobRequest, decode_blob_ack_response,
    decode_blob_read_response, decode_blob_request, decode_sql_request, decode_sql_response,
    encode_blob_request, encode_blob_response, encode_sql_error_response, encode_sql_ok_response,
    encode_sql_request, fill_frame,
};

fn assert_trailing_byte_rejected<T, E>(bytes: &[u8], decode: fn(&[u8]) -> Result<T, E>) {
    let mut extended = Vec::with_capacity(bytes.len() + 1);
    extended.extend_from_slice(bytes);
    extended.push(0xFF);
    assert!(
        decode(&extended).is_err(),
        "frame decoder must reject trailing bytes after a valid frame"
    );
}

fn sql_values_bit_equal(left: &SqlValue, right: &SqlValue) -> bool {
    match (left, right) {
        (SqlValue::Null, SqlValue::Null) => true,
        (SqlValue::Integer(a), SqlValue::Integer(b)) => a == b,
        (SqlValue::Real(a), SqlValue::Real(b)) => a.to_bits() == b.to_bits(),
        (SqlValue::Text(a), SqlValue::Text(b)) => a == b,
        (SqlValue::Blob(a), SqlValue::Blob(b)) => a == b,
        _ => false,
    }
}

pub(crate) fn check_host_sql_and_blob_frame_decoders(bytes: &[u8]) {
    if decode_sql_response(bytes).is_ok() {
        assert_trailing_byte_rejected(bytes, decode_sql_response);
    }
    if decode_blob_read_response(bytes).is_ok() {
        assert_trailing_byte_rejected(bytes, decode_blob_read_response);
    }
    if decode_blob_ack_response(bytes).is_ok() {
        assert_trailing_byte_rejected(bytes, decode_blob_ack_response);
    }
    if decode_sql_request(bytes).is_ok() {
        assert_trailing_byte_rejected(bytes, decode_sql_request);
    }
    if decode_blob_request(bytes).is_ok() {
        assert_trailing_byte_rejected(bytes, decode_blob_request);
    }

    if bytes.len() > 1 {
        let truncated = &bytes[..bytes.len() - 1];
        let _ = decode_sql_response(truncated);
        let _ = decode_blob_read_response(truncated);
        let _ = decode_blob_ack_response(truncated);
        let _ = decode_sql_request(truncated);
        let _ = decode_blob_request(truncated);
    }
}

#[test]
fn fuzz_host_sql_and_blob_frame_decoders_never_panic() {
    bolero::check!().for_each(|bytes: &[u8]| check_host_sql_and_blob_frame_decoders(bytes));
}

fn build_sql_value(tag: u8, int_val: i64, real_bits: u64, text: &str, blob: &[u8]) -> SqlValue {
    match tag % 6 {
        0 => SqlValue::Null,
        1 => SqlValue::Integer(int_val),
        2 => {
            let f = f64::from_bits(real_bits);
            SqlValue::Real(if f.is_finite() { f } else { 0.25 })
        }
        3 => SqlValue::Text(text.to_owned()),
        4 => SqlValue::Blob(blob.to_vec()),
        _ => SqlValue::Real(match (tag / 6) % 3 {
            0 => f64::NAN,
            1 => f64::INFINITY,
            _ => f64::NEG_INFINITY,
        }),
    }
}

fn check_blob_roundtrip_and_zeroization(blob_key: &str, blob_data: &[u8]) {
    for (req, expected) in [
        (
            FuzzBlobRequest::Read,
            FuzzHostBlobRequest::Read(blob_key.to_owned()),
        ),
        (
            FuzzBlobRequest::Write(blob_data),
            FuzzHostBlobRequest::Write(blob_key.to_owned(), blob_data.to_vec()),
        ),
        (
            FuzzBlobRequest::Delete,
            FuzzHostBlobRequest::Delete(blob_key.to_owned()),
        ),
    ] {
        let frame = encode_blob_request(req, blob_key).unwrap();
        assert_eq!(
            frame.capacity(),
            frame.len(),
            "blob request frame must be single-allocation exact capacity"
        );
        assert_eq!(decode_blob_request(&frame).unwrap(), expected);
        assert_trailing_byte_rejected(&frame, decode_blob_request);
    }

    let data_frame = encode_blob_response(&FuzzHostBlobReply::Data(blob_data.to_vec()));
    assert_eq!(
        decode_blob_read_response(&data_frame).unwrap(),
        Some(blob_data.to_vec())
    );
    assert!(decode_blob_ack_response(&data_frame).is_err());

    let nf_frame = encode_blob_response(&FuzzHostBlobReply::NotFound);
    assert_eq!(decode_blob_read_response(&nf_frame).unwrap(), None);
    assert!(decode_blob_ack_response(&nf_frame).is_err());

    let ok_frame = encode_blob_response(&FuzzHostBlobReply::Done);
    assert!(decode_blob_ack_response(&ok_frame).is_ok());
    assert!(decode_blob_read_response(&ok_frame).is_err());

    let fail_frame = encode_blob_response(&FuzzHostBlobReply::Failed(blob_key.to_owned()));
    assert!(decode_blob_read_response(&fail_frame).is_err());
    assert!(decode_blob_ack_response(&fail_frame).is_err());

    let full_frame = encode_blob_response(&FuzzHostBlobReply::StorageFull(blob_key.to_owned()));
    assert_eq!(
        decode_blob_read_response(&full_frame),
        Err(tearleads_engine::blobs::BlobError::StorageFull(
            blob_key.to_owned()
        ))
    );
    assert_eq!(
        decode_blob_ack_response(&full_frame),
        Err(tearleads_engine::blobs::BlobError::StorageFull(
            blob_key.to_owned()
        ))
    );

    let mut secret_out = Vec::with_capacity(blob_data.len() + 8);
    let fill_res = fill_frame(&mut secret_out, |buf| {
        buf.extend_from_slice(blob_data);
        buf.extend_from_slice(b"secret");
        Err("simulated frame error")
    });
    assert!(fill_res.is_err());
    assert!(
        secret_out.iter().all(|&b| b == 0),
        "fill_frame must zeroize all written bytes on error"
    );
}

#[test]
fn fuzz_host_sql_and_blob_request_roundtrip_and_zeroization() {
    bolero::check!()
        .with_type::<(
            String,
            Vec<(u8, i64, u64, String, Vec<u8>)>,
            u8,
            String,
            Vec<u8>,
            u64,
        )>()
        .for_each(
            |(sql, raw_bindings, error_sel, blob_key, blob_data, rows_affected)| {
                let bindings: Vec<SqlValue> = raw_bindings
                    .iter()
                    .take(8)
                    .map(|(t, i, r, s, b)| build_sql_value(*t, *i, *r, s, b))
                    .collect();
                let has_non_finite = bindings
                    .iter()
                    .any(|v| matches!(v, SqlValue::Real(r) if !r.is_finite()));
                let query = SqlQuery {
                    sql: sql.clone(),
                    bindings: bindings.clone(),
                };

                if has_non_finite {
                    assert!(matches!(
                        encode_sql_request(&query),
                        Err(PortError::InvalidInput(_))
                    ));
                } else {
                    let frame = encode_sql_request(&query).unwrap();
                    assert_eq!(
                        frame.capacity(),
                        frame.len(),
                        "SQL request frame must be single-allocation exact capacity"
                    );
                    assert_eq!(decode_sql_request(&frame).unwrap(), query);
                    assert_trailing_byte_rejected(&frame, decode_sql_request);
                    if frame.len() > 1 {
                        assert!(decode_sql_request(&frame[..frame.len() - 1]).is_err());
                    }

                    let cols: Vec<String> = (0..bindings.len()).map(|i| format!("c{i}")).collect();
                    let rows = if cols.is_empty() {
                        Vec::new()
                    } else {
                        vec![bindings.clone()]
                    };
                    let ok_frame = encode_sql_ok_response(&cols, &rows, *rows_affected).unwrap();
                    let decoded = decode_sql_response(&ok_frame).unwrap();
                    assert_eq!(decoded.rows_affected, *rows_affected);
                    assert_eq!(decoded.rows.len(), rows.len());
                    if let Some(decoded_row) = decoded.rows.first() {
                        for (col, expected_val) in cols.iter().zip(&bindings) {
                            let actual = decoded_row
                                .columns
                                .get(col)
                                .expect("decoded row must contain every encoded column");
                            assert!(
                                sql_values_bit_equal(actual, expected_val),
                                "decoded cell for {col} diverged from encoded binding"
                            );
                        }
                    }
                    assert_trailing_byte_rejected(&ok_frame, decode_sql_response);
                }

                let port_err = match error_sel % 6 {
                    0 => PortError::Busy(blob_key.clone()),
                    1 => PortError::Io(blob_key.clone()),
                    2 => PortError::Unavailable(blob_key.clone()),
                    3 => PortError::InvalidInput(blob_key.clone()),
                    4 => PortError::CryptoFailed(blob_key.clone()),
                    _ => PortError::StorageFull(blob_key.clone()),
                };
                let err_frame = encode_sql_error_response(&port_err);
                assert_eq!(decode_sql_response(&err_frame), Err(port_err));

                check_blob_roundtrip_and_zeroization(blob_key, blob_data);
            },
        );
}
