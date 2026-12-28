//! Seed-target registry mapping every committed `seeds/*.hex` file to its
//! Bolero/libFuzzer target function and structured domain-shape replay check.

use bolero::TypeGenerator;
use bolero::generator::bolero_generator::driver::{ByteSliceDriver, Options};
use tearleads_core::canonical::parse_canonical_json;
use tearleads_engine::admin::org_read_model::parse_org_read_model_page;
use tearleads_engine::sync::http::canonical_auth_origin;
use tearleads_engine::sync::purge_selection::PurgeSelection;
use tearleads_engine::sync::ws_codec::parse_ws_server_message;
use tearleads_engine_wasm::fuzz_codec::decode_sql_response;
use tearleads_native::sync_parsers::{
    parse_background_sync_request_json, parse_native_sync_config_json,
};
use tearleads_proto::Message as _;
use tearleads_proto::engine::v1::RemoteOrgWorkflowRequest;
use tearleads_proto::v1::RpcRequest;

use crate::{
    attachments, backup, canonical, client_and_viewmodels, crypto, engine, keying, native_sync_abi,
    phase4_intents, rpc_dispatch, schema, sql_codec, storage_session, transparency,
};

pub(crate) struct SeedTargetSpec {
    pub(crate) file_name: &'static str,
    pub(crate) target_path: &'static str,
    /// Replays one seed through the target harness and returns `true` when the
    /// decoded input matches the structured domain shape documented for that
    /// seed file (proving the framing matches the target).
    pub(crate) replay: fn(&[u8]) -> bool,
}

fn replay_typed<T: TypeGenerator>(
    bytes: &[u8],
    check: fn(&T),
    matches_domain: fn(&T) -> bool,
) -> bool {
    let options = Options::default();
    let mut driver = ByteSliceDriver::new(bytes, &options);
    if let Some(value) = T::generate(&mut driver) {
        check(&value);
        return matches_domain(&value);
    }
    false
}

pub(crate) const SEED_TARGETS: &[SeedTargetSpec] = &[
    SeedTargetSpec {
        file_name: "attachments-blob-v2-envelope.hex",
        target_path: "attachments::fuzz_parse_blob_v2_envelope_never_panics",
        replay: |bytes| {
            attachments::check_parse_blob_v2_envelope(bytes);
            bytes.starts_with(b"TLB2") && bytes.len() > 8
        },
    },
    SeedTargetSpec {
        file_name: "backup-header-parsers.hex",
        target_path: "backup::fuzz_backup_header_parsers_arbitrary_bytes_never_panic",
        replay: |bytes| {
            replay_typed::<(Vec<u8>, u32)>(
                bytes,
                backup::check_backup_header_parsers_arbitrary_bytes,
                |(buf, idx)| buf.starts_with(b"TBU1") && *idx == 0,
            )
        },
    },
    SeedTargetSpec {
        file_name: "backup-ddl-validator.hex",
        target_path: "backup::fuzz_backup_ddl_validator_never_panics_and_rejects_injections",
        replay: |bytes| {
            replay_typed::<(String, String, bool)>(
                bytes,
                backup::check_backup_ddl_validator,
                |(table, sql, allow_fts)| {
                    table == "notes" && sql.starts_with("CREATE TABLE") && !allow_fts
                },
            )
        },
    },
    SeedTargetSpec {
        file_name: "canonical-json.hex",
        target_path: "canonical::fuzz_parse_and_canonicalize_json_idempotent",
        replay: |bytes| {
            replay_typed::<String>(
                bytes,
                |input| canonical::check_parse_and_canonicalize_json(input),
                |input| input.starts_with('{') && parse_canonical_json(input).is_ok(),
            )
        },
    },
    SeedTargetSpec {
        file_name: "fts5-hybrid-search.hex",
        target_path: "client_and_viewmodels::fuzz_fts5_hybrid_search_and_snippets",
        replay: |bytes| {
            replay_typed::<(String, String, String, String)>(
                bytes,
                client_and_viewmodels::check_fts5_hybrid_search_and_snippets,
                |(q, _title, body, _fb)| q == "alpha beta" && body.contains("alpha"),
            )
        },
    },
    SeedTargetSpec {
        file_name: "catchup-state-machine.hex",
        target_path: "client_and_viewmodels::fuzz_catch_up_state_machine_tla_safety_invariants",
        replay: |bytes| {
            replay_typed::<Vec<(u8, u8, u8, u8, u8)>>(
                bytes,
                |steps| client_and_viewmodels::check_catch_up_state_machine_tla_safety(steps),
                |steps| {
                    steps.len() >= 4
                        && steps.iter().any(|s| s.0 % 10 == 0)
                        && steps.iter().any(|s| s.0 % 10 == 8)
                },
            )
        },
    },
    SeedTargetSpec {
        file_name: "crypto-untrusted-envelopes.hex",
        target_path: "crypto::fuzz_untrusted_seed_phrase_and_envelope_inputs",
        replay: |bytes| {
            replay_typed::<(String, Vec<u8>, Vec<u8>, Vec<u8>, Vec<u8>)>(
                bytes,
                crypto::check_untrusted_seed_phrase_and_envelope,
                |(phrase, key, iv, ct, _aad)| {
                    phrase.contains("abandon")
                        && key.len() == 32
                        && iv.len() == 12
                        && !ct.is_empty()
                },
            )
        },
    },
    SeedTargetSpec {
        file_name: "engine-blob-and-tbu-decoder.hex",
        target_path: "engine::fuzz_encrypted_blob_envelope_and_tbu_v19_decoder_never_panic",
        replay: |bytes| {
            replay_typed::<Vec<u8>>(
                bytes,
                |buf| engine::check_encrypted_blob_envelope_and_tbu_decoder(buf),
                |buf| buf.starts_with(b"TBU1") && buf.len() >= 36,
            )
        },
    },
    SeedTargetSpec {
        file_name: "engine-ws-and-auth-origin.hex",
        target_path: "engine::fuzz_ws_server_message_and_auth_origin_never_panic",
        replay: |bytes| {
            replay_typed::<String>(
                bytes,
                |text| engine::check_ws_server_message_and_auth_origin(text),
                |text| canonical_auth_origin(text).is_ok() || parse_ws_server_message(text).is_ok(),
            )
        },
    },
    SeedTargetSpec {
        file_name: "engine-wire-decoders.hex",
        target_path: "engine::fuzz_projection_and_document_sync_wire_decoders_never_panic",
        replay: |bytes| {
            replay_typed::<String>(
                bytes,
                |text| engine::check_projection_and_document_sync_wire_decoders(text),
                |text| {
                    serde_json::from_str::<serde_json::Value>(text).is_ok_and(|val| val.is_object())
                },
            )
        },
    },
    SeedTargetSpec {
        file_name: "keying-artifact-verifiers.hex",
        target_path: "keying::fuzz_keying_artifact_verifiers_arbitrary_json_and_notes",
        replay: |bytes| {
            replay_typed::<(String, Vec<String>, u8, Vec<u8>)>(
                bytes,
                keying::check_keying_artifact_verifiers,
                |(json, notes, kind, payload)| {
                    json.starts_with('{') && !notes.is_empty() && *kind == 0 && !payload.is_empty()
                },
            )
        },
    },
    SeedTargetSpec {
        file_name: "rpc-raw-dispatch.hex",
        target_path: "rpc_dispatch::fuzz_raw_rpc_dispatch_never_panics",
        replay: |bytes| {
            replay_typed::<Vec<u8>>(
                bytes,
                |buf| rpc_dispatch::check_raw_rpc_dispatch(buf),
                |buf| RpcRequest::decode(buf.as_slice()).is_ok_and(|req| !req.method.is_empty()),
            )
        },
    },
    SeedTargetSpec {
        file_name: "rpc-registered-methods.hex",
        target_path: "rpc_dispatch::fuzz_every_registered_rpc_method_with_arbitrary_payload",
        replay: |bytes| {
            replay_typed::<(usize, Vec<u8>)>(
                bytes,
                rpc_dispatch::check_registered_rpc_method_payload,
                |(method_idx, payload)| *method_idx == 42 && !payload.is_empty(),
            )
        },
    },
    SeedTargetSpec {
        file_name: "schema-local-ledger.hex",
        target_path: "schema::fuzz_parse_and_restorable_local_schema_ledger_never_panics_and_enforces_history",
        replay: |bytes| {
            replay_typed::<Vec<(i64, String, u8)>>(
                bytes,
                |raw| schema::check_parse_and_restorable_local_schema_ledger(raw),
                |raw| {
                    raw.first().is_some_and(|(ver, name, kind)| {
                        *ver == 1 && name == "v1_initial_schema" && *kind == 0
                    })
                },
            )
        },
    },
    SeedTargetSpec {
        file_name: "storage-session-recovery.hex",
        target_path: "storage_session::fuzz_storage_session_monotonic_revisions_and_recovery",
        replay: |bytes| {
            replay_typed::<Vec<(u8, bool, String, String, i64)>>(
                bytes,
                |ops| storage_session::check_storage_session_monotonic_revisions(ops),
                |ops| ops.len() >= 3 && ops.iter().any(|op| !op.1) && ops.iter().any(|op| op.1),
            )
        },
    },
    SeedTargetSpec {
        file_name: "host-sql-blob-frames.hex",
        target_path: "sql_codec::fuzz_host_sql_and_blob_frame_decoders_never_panic",
        replay: |bytes| {
            sql_codec::check_host_sql_and_blob_frame_decoders(bytes);
            decode_sql_response(bytes).is_ok()
        },
    },
    SeedTargetSpec {
        file_name: "native-sync-abi-json.hex",
        target_path: "native_sync_abi::fuzz_native_sync_config_and_background_request_json",
        replay: |bytes| {
            native_sync_abi::check_native_sync_config_and_background_request_json(bytes);
            parse_native_sync_config_json(bytes).is_ok()
                || parse_background_sync_request_json(bytes).is_ok()
        },
    },
    SeedTargetSpec {
        file_name: "phase4-plain-intent-proto.hex",
        target_path: "phase4_intents::fuzz_phase4_plain_intent_org_share_and_placement_proto",
        replay: |bytes| {
            phase4_intents::check_phase4_plain_intent_proto(bytes);
            bytes.first() == Some(&0)
                && RemoteOrgWorkflowRequest::decode(&bytes[1..]).is_ok_and(|req| {
                    req.operation != 0
                        && req
                            .organization_id
                            .as_deref()
                            .is_some_and(|id| !id.is_empty())
                })
        },
    },
    SeedTargetSpec {
        file_name: "phase4-org-read-model-and-purge.hex",
        target_path: "phase4_intents::fuzz_phase4_org_read_model_and_purge_selection_parsers",
        replay: |bytes| {
            phase4_intents::check_phase4_org_read_model_and_purge_selection(bytes);
            core::str::from_utf8(bytes).is_ok_and(|text| {
                serde_json::from_str::<serde_json::Value>(text)
                    .ok()
                    .and_then(|v| parse_org_read_model_page(&v, "org-fuzz").ok())
                    .is_some()
                    || PurgeSelection::resume(text, "folder-root", false).is_ok()
            })
        },
    },
    SeedTargetSpec {
        file_name: "transparency-untrusted-verifiers.hex",
        target_path: "transparency::fuzz_transparency_verifiers_arbitrary_untrusted_inputs",
        replay: |bytes| {
            replay_typed::<(u64, u64, u64, [u8; 32], [u8; 32], Vec<[u8; 32]>, bool)>(
                bytes,
                transparency::check_transparency_verifiers_untrusted,
                |(first, second, _idx, _a, _b, proof, _flag)| {
                    *first == 1 && *second == 2 && !proof.is_empty()
                },
            )
        },
    },
];
