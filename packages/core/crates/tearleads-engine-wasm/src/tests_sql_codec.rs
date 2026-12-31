//! Round-trip, property, rejection, and wipe tests for the `host_sql_exec` /
//! `host_blob_op` binary frame codec.

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use std::cell::{Cell, RefCell};
use std::collections::BTreeMap;

use tearleads_client::ports::{PortError, SqlQuery, SqlValue, StoragePort as _};
use tearleads_engine::blobs::BlobError;
use tearleads_proto::Message as _;
use tearleads_proto::v1::{RpcRequest, RpcResponse, rpc_response};
use tearleads_runtime::{EngineHostCallbacks, WasmEngineState, dispatch_engine_proto_with_state};
use tearleads_sqlite::NativeSqliteConnection;

use crate::host_frame::HOST_FRAME_VERSION;
use crate::sql_codec::{
    BlobRequest, decode_blob_ack_response, decode_blob_read_response, decode_sql_response,
    encode_blob_request, encode_sql_request, fill_frame,
};
use crate::sql_codec_host::{
    HostBlobReply, HostBlobRequest, decode_blob_request, decode_sql_request, encode_blob_response,
    encode_sql_error_response, encode_sql_ok_response,
};
use crate::wasm_abi::{FramedEngineHost, FramedHostTransport};

struct FramedMemoryTransport {
    db: RefCell<NativeSqliteConnection>,
    blobs: RefCell<BTreeMap<String, Vec<u8>>>,
    rng_counter: Cell<u64>,
}

impl FramedMemoryTransport {
    fn open_memory() -> Result<Self, Box<dyn std::error::Error>> {
        Ok(Self {
            db: RefCell::new(NativeSqliteConnection::open_memory()?),
            blobs: RefCell::new(BTreeMap::new()),
            rng_counter: Cell::new(1),
        })
    }
}

impl FramedHostTransport for FramedMemoryTransport {
    fn sql_exec(&self, request: &[u8]) -> Vec<u8> {
        let query = match decode_sql_request(request) {
            Ok(query) => query,
            Err(reason) => {
                return encode_sql_error_response(&PortError::InvalidInput(reason.to_owned()));
            }
        };
        match self.db.borrow_mut().exec(&query) {
            Ok(out) => {
                let columns: Vec<String> = out
                    .rows
                    .first()
                    .map(|r| r.columns.keys().cloned().collect())
                    .unwrap_or_default();
                let rows: Vec<Vec<SqlValue>> = out
                    .rows
                    .iter()
                    .map(|r| {
                        columns
                            .iter()
                            .map(|c| r.columns.get(c).cloned().unwrap_or(SqlValue::Null))
                            .collect()
                    })
                    .collect();
                encode_sql_ok_response(&columns, &rows, out.rows_affected).unwrap_or_else(
                    |reason| encode_sql_error_response(&PortError::Io(reason.to_owned())),
                )
            }
            Err(err) => encode_sql_error_response(&err),
        }
    }

    fn blob_op(&self, request: &[u8]) -> Vec<u8> {
        let reply = match decode_blob_request(request) {
            Ok(HostBlobRequest::Read(key)) => self
                .blobs
                .borrow()
                .get(&key)
                .map_or(HostBlobReply::NotFound, |b| HostBlobReply::Data(b.clone())),
            Ok(HostBlobRequest::Write(key, bytes)) => {
                let _ = self.blobs.borrow_mut().insert(key, bytes);
                HostBlobReply::Done
            }
            Ok(HostBlobRequest::Delete(key)) => {
                let _ = self.blobs.borrow_mut().remove(&key);
                HostBlobReply::Done
            }
            Err(reason) => HostBlobReply::Failed(reason.to_owned()),
        };
        encode_blob_response(&reply)
    }

    fn now_ms(&self) -> u64 {
        1_775_044_800_000
    }

    fn fill_random(&self, dst: &mut [u8]) -> Result<(), PortError> {
        for slot in dst.iter_mut() {
            let next = self
                .rng_counter
                .get()
                .wrapping_mul(6_364_136_223_846_793_005)
                .wrapping_add(1);
            self.rng_counter.set(next);
            *slot = (next >> 56) as u8;
        }
        Ok(())
    }
}

/// Deterministic xorshift generator: the same cases on every run.
struct Rng(u64);

impl Rng {
    fn next(&mut self) -> u64 {
        self.0 ^= self.0 << 13;
        self.0 ^= self.0 >> 7;
        self.0 ^= self.0 << 17;
        self.0
    }

    fn below(&mut self, bound: usize) -> usize {
        usize::try_from(self.next() % u64::try_from(bound).unwrap()).unwrap()
    }

    fn bytes(&mut self, max: usize) -> Vec<u8> {
        let len = self.below(max + 1);
        (0..len).map(|_| self.next().to_le_bytes()[0]).collect()
    }

    fn text(&mut self, max: usize) -> String {
        const ALPHABET: [&str; 8] = ["a", "Z", "0", " ", "\u{0}", "é", "日", "🚀"];
        let len = self.below(max + 1);
        (0..len).map(|_| ALPHABET[self.below(8)]).collect()
    }

    fn value(&mut self) -> SqlValue {
        match self.below(5) {
            0 => SqlValue::Null,
            1 => SqlValue::Integer(i64::from_le_bytes(self.next().to_le_bytes())),
            2 => {
                let real = f64::from_bits(self.next());
                SqlValue::Real(if real.is_finite() { real } else { 0.5 })
            }
            3 => SqlValue::Text(self.text(12)),
            _ => SqlValue::Blob(self.bytes(24)),
        }
    }
}

fn query(bindings: Vec<SqlValue>) -> SqlQuery {
    SqlQuery {
        sql: "SELECT ?1".to_owned(),
        bindings,
    }
}

#[test]
fn sql_request_roundtrips_i64_extremes_and_binary_blobs_losslessly() {
    let original = query(vec![
        SqlValue::Null,
        SqlValue::Integer(i64::MIN),
        SqlValue::Integer(i64::MAX),
        SqlValue::Integer(9_007_199_254_740_993),
        SqlValue::Real(3.25),
        SqlValue::Real(-0.0),
        SqlValue::Text("café 🚀".to_owned()),
        SqlValue::Blob(vec![0, 1, 254, 255]),
    ]);
    let frame = encode_sql_request(&original).unwrap();
    assert_eq!(frame[0], HOST_FRAME_VERSION);
    let decoded = decode_sql_request(&frame).unwrap();
    assert_eq!(decoded, original);
    assert!(matches!(decoded.bindings[5], SqlValue::Real(z) if z.is_sign_negative()));
}

#[test]
fn sql_request_rejects_non_finite_reals_before_writing_any_binding() {
    for real in [f64::NAN, f64::INFINITY, f64::NEG_INFINITY] {
        let rejected = encode_sql_request(&query(vec![
            SqlValue::Text("secret".to_owned()),
            SqlValue::Real(real),
        ]));
        assert_eq!(
            rejected,
            Err(PortError::InvalidInput(
                "SQL real binding must be finite".to_owned()
            ))
        );
    }
}

#[test]
fn request_frames_are_allocated_once_at_their_exact_size() {
    let mut rng = Rng(0x5eed_0001);
    for _ in 0..200 {
        let bindings = (0..rng.below(9)).map(|_| rng.value()).collect();
        let frame = encode_sql_request(&SqlQuery {
            sql: rng.text(40),
            bindings,
        })
        .unwrap();
        assert_eq!(frame.capacity(), frame.len());
        let data = rng.bytes(64);
        for request in [
            BlobRequest::Read,
            BlobRequest::Delete,
            BlobRequest::Write(&data),
        ] {
            let frame = encode_blob_request(request, &rng.text(20)).unwrap();
            assert_eq!(frame.capacity(), frame.len());
        }
    }
}

#[test]
fn a_frame_that_fails_to_fill_is_wiped() {
    let mut out = Vec::with_capacity(32);
    let failed = fill_frame(&mut out, |frame| {
        frame.extend_from_slice(b"secret binding");
        Err("rejected")
    });
    assert_eq!(failed, Err("rejected"));
    assert_eq!(out, vec![0_u8; 1 + b"secret binding".len()]);
}

#[test]
fn random_queries_and_results_roundtrip_through_both_codecs() {
    let mut rng = Rng(0x5eed_0002);
    for _ in 0..500 {
        let original = SqlQuery {
            sql: rng.text(60),
            bindings: (0..rng.below(8)).map(|_| rng.value()).collect(),
        };
        let frame = encode_sql_request(&original).unwrap();
        assert_eq!(decode_sql_request(&frame).unwrap(), original);

        let width = rng.below(5);
        let columns: Vec<String> = (0..width).map(|i| format!("c{i}")).collect();
        let row_count = if width == 0 { 0 } else { rng.below(6) };
        let rows: Vec<Vec<SqlValue>> = (0..row_count)
            .map(|_| (0..width).map(|_| rng.value()).collect())
            .collect();
        let rows_affected = rng.next();
        let frame = encode_sql_ok_response(&columns, &rows, rows_affected).unwrap();
        let decoded = decode_sql_response(&frame).unwrap();
        assert_eq!(decoded.rows_affected, rows_affected);
        assert_eq!(decoded.rows.len(), rows.len());
        for (decoded_row, row) in decoded.rows.iter().zip(&rows) {
            assert!(
                decoded.rows[0]
                    .columns
                    .shares_names_with(&decoded_row.columns)
            );
            for (column, cell) in columns.iter().zip(row) {
                assert_eq!(decoded_row.columns.get(column), Some(cell));
            }
        }

        let key = rng.text(16);
        let data = rng.bytes(48);
        let frame = encode_blob_request(BlobRequest::Write(&data), &key).unwrap();
        assert_eq!(
            decode_blob_request(&frame).unwrap(),
            HostBlobRequest::Write(key, data.clone())
        );
        let frame = encode_blob_response(&HostBlobReply::Data(data.clone()));
        assert_eq!(decode_blob_read_response(&frame), Ok(Some(data)));
    }
}

/// Every decoder must return (never panic, never over-allocate) on any bytes.
fn decode_everything(frame: &[u8]) {
    let _ = decode_sql_response(frame);
    let _ = decode_blob_read_response(frame);
    let _ = decode_blob_ack_response(frame);
    let _ = decode_sql_request(frame);
    let _ = decode_blob_request(frame);
}

#[test]
fn mutated_and_random_frames_never_panic_a_decoder() {
    let mut rng = Rng(0x5eed_0003);
    let seeds = [
        encode_sql_request(&query(vec![
            SqlValue::Integer(7),
            SqlValue::Text("abc".to_owned()),
            SqlValue::Blob(vec![1, 2, 3]),
            SqlValue::Real(1.5),
        ]))
        .unwrap(),
        encode_sql_ok_response(
            &["a".to_owned(), "b".to_owned()],
            &[vec![SqlValue::Integer(1), SqlValue::Text("x".to_owned())]],
            1,
        )
        .unwrap(),
        encode_blob_request(BlobRequest::Write(&[9, 8, 7]), "key").unwrap(),
        encode_blob_response(&HostBlobReply::Data(vec![1, 2, 3, 4])),
        encode_blob_response(&HostBlobReply::Failed("boom".to_owned())),
    ];
    for _ in 0..20_000 {
        let mut frame = seeds[rng.below(seeds.len())].clone();
        for _ in 0..=rng.below(3) {
            match rng.below(4) {
                0 if !frame.is_empty() => {
                    let at = rng.below(frame.len());
                    frame[at] ^= 1 << rng.below(8);
                }
                1 if !frame.is_empty() => {
                    let at = rng.below(frame.len());
                    frame[at] = 0xff;
                }
                2 => frame.truncate(rng.below(frame.len() + 1)),
                _ => frame.extend(rng.bytes(6)),
            }
        }
        decode_everything(&frame);
    }
    for _ in 0..20_000 {
        let mut frame = rng.bytes(40);
        if let Some(first) = frame.first_mut()
            && rng.below(4) != 0
        {
            *first = HOST_FRAME_VERSION;
        }
        decode_everything(&frame);
    }
}

#[test]
fn every_strict_prefix_and_extension_of_a_valid_frame_is_rejected() {
    let response = encode_sql_ok_response(
        &["a".to_owned(), "b".to_owned()],
        &[
            vec![SqlValue::Integer(1), SqlValue::Blob(vec![1, 2])],
            vec![SqlValue::Null, SqlValue::Text("x".to_owned())],
        ],
        2,
    )
    .unwrap();
    assert!(decode_sql_response(&response).is_ok());
    for len in 0..response.len() {
        assert!(decode_sql_response(&response[..len]).is_err(), "{len}");
    }
    let mut extended = response;
    extended.push(0);
    assert!(decode_sql_response(&extended).is_err());

    let blob = encode_blob_response(&HostBlobReply::Data(vec![5, 6, 7]));
    for len in 0..blob.len() {
        assert!(decode_blob_read_response(&blob[..len]).is_err(), "{len}");
    }
}

#[test]
fn counts_larger_than_the_frame_are_refused_before_anything_is_allocated() {
    let reason = |frame: &[u8]| match decode_sql_response(frame) {
        Err(PortError::Io(message)) => message,
        other => panic!("expected a malformed frame, got {other:?}"),
    };
    let mut columns = vec![HOST_FRAME_VERSION, 0];
    columns.extend_from_slice(&0_u64.to_le_bytes());
    columns.extend_from_slice(&u32::MAX.to_le_bytes());
    assert_eq!(
        reason(&columns),
        "malformed host SQL response frame: frame column count exceeds frame size"
    );
    let mut rows = vec![HOST_FRAME_VERSION, 0];
    rows.extend_from_slice(&0_u64.to_le_bytes());
    rows.extend_from_slice(&1_u32.to_le_bytes());
    rows.extend_from_slice(&1_u32.to_le_bytes());
    rows.push(b'a');
    rows.extend_from_slice(&u32::MAX.to_le_bytes());
    rows.push(0);
    assert_eq!(
        reason(&rows),
        "malformed host SQL response frame: frame cell count exceeds frame size"
    );
}

#[test]
fn host_callbacks_carry_sql_and_blobs_through_the_binary_frames()
-> Result<(), Box<dyn std::error::Error>> {
    let host = FramedEngineHost(FramedMemoryTransport::open_memory()?);
    let exec = |sql: &str, bindings: Vec<SqlValue>| {
        host.exec_sql_direct(&SqlQuery {
            sql: sql.to_owned(),
            bindings,
        })
    };
    let _ = exec("CREATE TABLE t (id INTEGER PRIMARY KEY, body BLOB)", vec![])?;
    let inserted = exec(
        "INSERT INTO t (id, body) VALUES (?1, ?2)",
        vec![
            SqlValue::Integer(i64::MAX),
            SqlValue::Blob(vec![0, 255, 16]),
        ],
    )?;
    assert_eq!(inserted.rows_affected, 1);
    let selected = exec("SELECT id, body FROM t", vec![])?;
    assert_eq!(selected.rows.len(), 1);
    assert_eq!(
        selected.rows[0].columns.get("id"),
        Some(&SqlValue::Integer(i64::MAX))
    );
    assert_eq!(
        selected.rows[0].columns.get("body"),
        Some(&SqlValue::Blob(vec![0, 255, 16]))
    );
    assert!(matches!(
        exec("SELECT * FROM missing", vec![]),
        Err(PortError::Io(_))
    ));

    assert_eq!(host.read_blob_direct("k")?, None);
    host.write_blob_direct("k", &[1, 2, 3])?;
    assert_eq!(host.read_blob_direct("k")?, Some(vec![1, 2, 3]));
    host.delete_blob_direct("k")?;
    assert_eq!(host.read_blob_direct("k")?, None);
    assert!(matches!(
        decode_blob_read_response(&[]),
        Err(BlobError::Io(m)) if m == "malformed host blob response frame: frame is truncated"
    ));

    // Also verify end-to-end stateful RPC dispatch through FramedEngineHost into tearleads-runtime.
    let _ = exec("DROP TABLE t", vec![])?;
    let mut state = WasmEngineState::new();
    let req = RpcRequest {
        method: "tearleads.engine.v1.EngineSystemService/MigrateSchema".to_owned(),
        payload: Vec::new(),
    };
    let resp_bytes = dispatch_engine_proto_with_state(&host, &mut state, &req.encode_to_vec());
    let resp = RpcResponse::decode(resp_bytes.as_slice())?;
    assert!(
        matches!(resp.result, Some(rpc_response::Result::Payload(_))),
        "expected MigrateSchema payload through framed binary SQL codec, got {resp:?}"
    );
    Ok(())
}
