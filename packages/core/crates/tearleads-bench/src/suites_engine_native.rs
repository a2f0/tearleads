//! Native host floor benchmarks: the full schema migration on a cold and on
//! an already migrated `NativeSqliteConnection`, and the fixed cost of one
//! `callRawProto` round trip for a routed error, a small response, and a
//! 5 KB document.

use std::rc::Rc;

use tearleads_proto::engine::v1 as pb;
use tearleads_proto::v1::{ErrorCode, RpcResponse, rpc_response};
use tearleads_proto::{Message as _, encode_rpc_request};

use crate::bench_case::{BenchCase, BenchCaseMeta, PhasedOp, meta};
use crate::engine_fixture::{
    ENGINE_SUITE, SteadyCall, method, note_text, open_workspace, save_note, upsert_folder,
};
use crate::native_engine::NativeEngine;
use crate::rpc_envelope::{decode_payload, expect_payload};

const FOLDER_ID: &str = "ctr-bench-native";
const NOTE_ID: &str = "note-bench-native";
/// Paragraphs in the note read back by the largest round trip: about 4.8 KB.
const NOTE_PARAGRAPHS: usize = 32;
/// Lower bound on the schema's table count, as the `tearleads-native`
/// conformance tests assert it; fewer means the engine did not report its schema.
const MIN_TABLE_COUNT: u32 = 70;

pub(crate) const SCHEMA_CASES: &[BenchCaseMeta] = &[
    meta("engine.schema.migrate-cold", 10),
    meta("engine.schema.migrate-warm", 50),
];

pub(crate) const NATIVE_CASES: &[BenchCaseMeta] = &[
    meta("engine.native.open-close-memory", 200),
    meta("engine.native.call-raw-proto.get-version", 2_000),
    meta("engine.native.call-raw-proto.unknown-method", 2_000),
    meta("engine.native.call-raw-proto.read-document-5kb", 200),
];

fn schema_version() -> Result<u32, String> {
    let engine = NativeEngine::open_memory()?;
    let version: pb::GetVersionResponse =
        engine.call(method::GET_VERSION, &pb::GetVersionRequest {})?;
    if version.table_count < MIN_TABLE_COUNT {
        return Err(format!(
            "the schema declares {} tables",
            version.table_count
        ));
    }
    Ok(version.schema_version)
}

/// `MigrateSchema` on a database opened, untimed, for that iteration alone.
struct ColdMigration {
    envelope: Vec<u8>,
    schema_version: u32,
    engine: Option<NativeEngine>,
    response: Vec<u8>,
}

impl PhasedOp for ColdMigration {
    fn prepare(&mut self) -> Result<(), String> {
        self.engine = Some(NativeEngine::open_memory()?);
        Ok(())
    }

    fn run(&mut self) -> Result<(), String> {
        let engine = self.engine.as_ref().ok_or("no engine was opened")?;
        self.response = engine.call_raw(&self.envelope)?;
        expect_payload(&self.response)
    }

    fn verify(&mut self) -> Result<(), String> {
        let response = std::mem::take(&mut self.response);
        let migrated: pb::MigrateSchemaResponse = decode_payload(&response)?;
        // Dropping the engine closes its handle and frees the database.
        self.engine = None;
        if migrated.schema_version == self.schema_version {
            Ok(())
        } else {
            Err(format!(
                "migrated to schema {}, expected {}",
                migrated.schema_version, self.schema_version
            ))
        }
    }
}

/// Builds the schema migration cases.
///
/// # Errors
/// Returns a diagnostic if the schema cannot be read or migrated.
pub(crate) fn push_schema_cases(cases: &mut Vec<BenchCase>) -> Result<(), String> {
    let schema_version = schema_version()?;
    let migrate = pb::MigrateSchemaRequest {};
    cases.push(BenchCase::phased(
        "engine.schema.migrate-cold",
        ENGINE_SUITE,
        10,
        ColdMigration {
            envelope: encode_rpc_request(method::MIGRATE_SCHEMA, &migrate),
            schema_version,
            engine: None,
            response: Vec::new(),
        },
    ));

    let engine = Rc::new(open_workspace()?);
    cases.push(
        SteadyCall::new(
            &engine,
            method::MIGRATE_SCHEMA,
            &migrate,
            |migrated: &pb::MigrateSchemaResponse| {
                if migrated.schema_version == schema_version {
                    Ok(())
                } else {
                    Err(format!("re-migrated to schema {}", migrated.schema_version))
                }
            },
        )?
        .into_case("engine.schema.migrate-warm", 50),
    );
    Ok(())
}

/// Builds the native round-trip cases.
///
/// # Errors
/// Returns a diagnostic if the workspace cannot be seeded.
pub(crate) fn push_native_cases(cases: &mut Vec<BenchCase>) -> Result<(), String> {
    cases.push(BenchCase::new(
        "engine.native.open-close-memory",
        ENGINE_SUITE,
        200,
        || NativeEngine::open_memory().map(drop),
    ));

    let engine = Rc::new(open_workspace()?);
    cases.push(
        SteadyCall::new(
            &engine,
            method::GET_VERSION,
            &pb::GetVersionRequest {},
            |version: &pb::GetVersionResponse| {
                if version.table_count >= MIN_TABLE_COUNT {
                    Ok(())
                } else {
                    Err(format!(
                        "the schema declares {} tables",
                        version.table_count
                    ))
                }
            },
        )?
        .into_case("engine.native.call-raw-proto.get-version", 2_000),
    );

    // The shortest path through the dispatcher: decode, route, and answer
    // `UNIMPLEMENTED` without touching SQLite.
    let unknown = encode_rpc_request(
        "tearleads.engine.v1.EngineSystemService/NoSuchRpc",
        &pb::GetVersionRequest {},
    );
    // The error is decoded once here; the timed call then only has to return
    // the same bytes, so the case measures no decoding of its own.
    let expected = engine.call_raw(&unknown)?;
    let decoded = RpcResponse::decode(expected.as_slice())
        .map_err(|err| format!("invalid RpcResponse: {err}"))?;
    match &decoded.result {
        Some(rpc_response::Result::Error(err))
            if err.code == i32::from(ErrorCode::Unimplemented) => {}
        other => return Err(format!("expected UNIMPLEMENTED, got {other:?}")),
    }
    let router = Rc::clone(&engine);
    cases.push(BenchCase::new(
        "engine.native.call-raw-proto.unknown-method",
        ENGINE_SUITE,
        2_000,
        move || {
            let response = router.call_raw(std::hint::black_box(&unknown))?;
            if std::hint::black_box(&response) == &expected {
                Ok(())
            } else {
                Err("the routed error changed between calls".to_owned())
            }
        },
    ));

    upsert_folder(&engine, FOLDER_ID, None, "Native")?;
    let text = note_text(0, NOTE_PARAGRAPHS);
    save_note(&engine, NOTE_ID, FOLDER_ID, &text)?;
    cases.push(
        SteadyCall::new(
            &engine,
            method::READ_DOCUMENT,
            &pb::ReadDocumentRequest {
                local_id: NOTE_ID.to_owned(),
            },
            |read: &pb::ReadDocumentResponse| {
                if read.text == text {
                    Ok(())
                } else {
                    Err(format!("read {} bytes of unexpected text", read.text.len()))
                }
            },
        )?
        .into_case("engine.native.call-raw-proto.read-document-5kb", 200),
    );
    Ok(())
}
