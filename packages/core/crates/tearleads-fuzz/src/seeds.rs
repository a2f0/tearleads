//! Deterministic UTF-8 hex seed-corpus parser, replay suite, and static
//! single-`bolero::check!()` readiness gate for `cargo bolero test --engine
//! libfuzzer`.
//!
//! Because this repository enforces zero committed binary files
//! (`agent-tool.json` `"binaries": { "allow": [] }`, rejecting any NUL byte)
//! and `.ls-lint.yml` forbids `__fuzz__` underscore directories, crash-free
//! seed corpora are committed as plain ASCII UTF-8 `.hex` files under
//! `packages/core/crates/tearleads-fuzz/seeds/<hyphenated-target>.hex`.
//!
//! Format (shared identically with `packages/core/scripts/libfuzzerCorpus.ts`):
//! - First non-blank line MUST be `# target: <module>::<test_fn>`
//! - Subsequent comment lines start with `#`
//! - Seed lines are either `empty` (0-byte seed) or even-length ASCII hex

use std::collections::BTreeSet;
use std::fs;
use std::path::{Path, PathBuf};

use bolero::TypeGenerator;
use bolero::generator::bolero_generator::driver::{ByteSliceDriver, Options};
use tearleads_core::canonical::parse_canonical_json;
use tearleads_engine::admin::org_read_model::parse_org_read_model_page;
use tearleads_engine::sync::http::canonical_auth_origin;
use tearleads_engine::sync::purge_selection::PurgeSelection;
use tearleads_engine::sync::ws_codec::parse_ws_server_message;
use tearleads_engine_wasm::sql_codec::decode_sql_response;
use tearleads_native::sync_parsers::{
    parse_background_sync_request_json, parse_native_sync_config_json,
};
use tearleads_proto::Message as _;
use tearleads_proto::v1::RpcRequest;

use crate::{
    attachments, backup, canonical, client_and_viewmodels, crypto, engine, keying, native_sync_abi,
    phase4_intents, rpc_dispatch, schema, sql_codec, storage_session, transparency,
};

struct SeedTargetSpec {
    file_name: &'static str,
    target_path: &'static str,
    /// Replays one seed through the target harness and returns `true` when the
    /// decoded input matches the structured domain shape documented for that
    /// seed file (proving the `ByteSliceDriver` framing matches the target).
    replay: fn(&[u8]) -> bool,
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

const SEED_TARGETS: &[SeedTargetSpec] = &[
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
            bytes.len() > 2 && bytes[0] == 0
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

fn seeds_dir() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("seeds")
}

fn decode_hex_line(line: &str, file: &Path, line_no: usize) -> Vec<u8> {
    if line == "empty" {
        return Vec::new();
    }
    assert!(
        line.len().is_multiple_of(2),
        "{}:{line_no}: hex seed must have even length",
        file.display()
    );
    let raw = line.as_bytes();
    let mut out = Vec::with_capacity(raw.len() / 2);
    for pair in raw.as_chunks::<2>().0 {
        let hi = hex_nibble(pair[0], file, line_no);
        let lo = hex_nibble(pair[1], file, line_no);
        out.push((hi << 4) | lo);
    }
    out
}

fn hex_nibble(byte: u8, file: &Path, line_no: usize) -> u8 {
    match byte {
        b'0'..=b'9' => byte - b'0',
        b'a'..=b'f' => byte - b'a' + 10,
        b'A'..=b'F' => byte - b'A' + 10,
        other => panic!(
            "{}:{line_no}: invalid hex byte 0x{other:02x}",
            file.display()
        ),
    }
}

fn parse_seed_file(path: &Path) -> (String, Vec<Vec<u8>>) {
    let raw = fs::read(path).unwrap_or_else(|e| panic!("failed to read {}: {e}", path.display()));
    assert!(
        !raw.contains(&0),
        "{} must be NUL-free ASCII UTF-8 text (agent-tool binary policy)",
        path.display()
    );
    let text = String::from_utf8(raw)
        .unwrap_or_else(|e| panic!("{} must be valid UTF-8: {e}", path.display()));

    let mut target: Option<String> = None;
    let mut seeds = Vec::new();
    for (idx, raw_line) in text.lines().enumerate() {
        let line_no = idx + 1;
        let trimmed = raw_line.trim();
        if trimmed.is_empty() {
            continue;
        }
        if target.is_none() {
            let rest = trimmed.strip_prefix("# target:").unwrap_or_else(|| {
                panic!(
                    "{}:{line_no}: first non-blank line must be `# target: <module>::<test_fn>`",
                    path.display()
                )
            });
            let parsed_target = rest.trim();
            assert!(
                parsed_target.contains("::"),
                "{}:{line_no}: invalid target path '{parsed_target}'",
                path.display()
            );
            target = Some(parsed_target.to_owned());
            continue;
        }
        assert!(
            !trimmed.starts_with("# target:"),
            "{}:{line_no}: duplicate `# target:` header",
            path.display()
        );
        if trimmed.starts_with('#') {
            continue;
        }
        seeds.push(decode_hex_line(trimmed, path, line_no));
    }

    let target = target.unwrap_or_else(|| {
        panic!(
            "{} is missing required `# target: <module>::<test_fn>` header",
            path.display()
        )
    });
    assert!(
        !seeds.is_empty(),
        "{} must contain at least one seed entry",
        path.display()
    );
    (target, seeds)
}

#[test]
fn replay_all_committed_seed_corpora() {
    let dir = seeds_dir();
    let entries = fs::read_dir(&dir)
        .unwrap_or_else(|e| panic!("failed to read seeds dir {}: {e}", dir.display()));
    let mut disk_files = BTreeSet::new();
    for entry in entries {
        let path = entry.expect("dir entry").path();
        if path.extension().and_then(|ext| ext.to_str()) == Some("hex") {
            let name = path
                .file_name()
                .and_then(|n| n.to_str())
                .expect("utf-8 file name")
                .to_owned();
            disk_files.insert(name);
        }
    }

    let registered_files: BTreeSet<String> = SEED_TARGETS
        .iter()
        .map(|spec| spec.file_name.to_owned())
        .collect();
    assert_eq!(
        disk_files, registered_files,
        "every seeds/*.hex file must be registered in SEED_TARGETS and vice versa"
    );

    for spec in SEED_TARGETS {
        let path = dir.join(spec.file_name);
        let (declared_target, seeds) = parse_seed_file(&path);
        assert_eq!(
            declared_target, spec.target_path,
            "{} target header must match registered harness path",
            spec.file_name
        );
        let mut domain_matches = 0_usize;
        for seed in &seeds {
            if (spec.replay)(seed) {
                domain_matches += 1;
            }
        }
        assert!(
            domain_matches >= 1,
            "{} must decode at least one seed to the expected structured domain input via ByteSliceDriver",
            spec.file_name
        );
    }
}

#[test]
fn all_fuzz_tests_have_at_most_one_bolero_check_for_libfuzzer() {
    let src_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("src");
    let entries = fs::read_dir(&src_dir).expect("read src dir");
    for entry in entries {
        let path = entry.expect("dir entry").path();
        if path.extension().and_then(|ext| ext.to_str()) != Some("rs") {
            continue;
        }
        if path.file_name().and_then(|n| n.to_str()) == Some("seeds.rs") {
            continue;
        }
        let content = fs::read_to_string(&path).expect("read rust source");
        let lines: Vec<&str> = content.lines().collect();
        let mut idx = 0;
        while idx < lines.len() {
            if lines[idx].trim() == "#[test]" {
                let start = idx;
                let mut check_count = 0_usize;
                let mut fn_name = "<unknown>";
                let mut brace_depth = 0_i32;
                let mut saw_body = false;
                idx += 1;
                while idx < lines.len() {
                    let line = lines[idx];
                    if fn_name == "<unknown>"
                        && let Some(rest) = line.trim().strip_prefix("fn ")
                    {
                        fn_name = rest.split('(').next().unwrap_or("<unknown>").trim();
                    }
                    if line.contains("bolero::check!") {
                        check_count += 1;
                    }
                    for ch in line.chars() {
                        if ch == '{' {
                            brace_depth += 1;
                            saw_body = true;
                        } else if ch == '}' {
                            brace_depth -= 1;
                        }
                    }
                    idx += 1;
                    if saw_body && brace_depth <= 0 {
                        break;
                    }
                }
                assert!(
                    check_count <= 1,
                    "{}:{} #[test] fn {fn_name} has {check_count} bolero::check!() calls; libFuzzer requires at most 1 per test",
                    path.display(),
                    start + 1
                );
            } else {
                idx += 1;
            }
        }
    }
}
