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

use tearleads_client::ports::{HttpMethod, PortError};
use tearleads_engine::admin::org_read_model::parse_org_read_model_page;
use tearleads_engine::sync::purge_selection::PurgeSelection;
use tearleads_engine_wasm::fuzz_codec::{
    decode_blob_ack_response, decode_blob_read_response, decode_blob_request, decode_sql_request,
    decode_sql_response,
};
use tearleads_native::sync_parsers::{
    ParsedBackgroundSyncRequest, organizations_refused_for_payment,
    parse_background_sync_request_json, parse_native_sync_config_json,
};
use tearleads_proto::Message as _;
use tearleads_proto::engine::v1::{
    MoveContainerRequest, RelinkDocumentRequest, RemoteContainerMutationRequest,
    RemoteOrgWorkflowRequest,
};

use crate::seeds_registry::SEED_TARGETS;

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
fn verify_phase4_codec_and_native_seed_variants() {
    let dir = seeds_dir();

    let (_, sql_blob_seeds) = parse_seed_file(&dir.join("host-sql-blob-frames.hex"));
    assert!(
        sql_blob_seeds
            .iter()
            .any(|s| decode_sql_response(s).is_ok())
    );
    assert!(
        sql_blob_seeds
            .iter()
            .any(|s| matches!(decode_sql_response(s), Err(PortError::Busy(_))))
    );
    assert!(
        sql_blob_seeds
            .iter()
            .any(|s| matches!(decode_sql_response(s), Err(PortError::StorageFull(_))))
    );
    assert!(
        sql_blob_seeds
            .iter()
            .any(|s| matches!(decode_blob_read_response(s), Ok(Some(_))))
    );
    assert!(
        sql_blob_seeds
            .iter()
            .any(|s| matches!(decode_blob_read_response(s), Ok(None)))
    );
    assert!(
        sql_blob_seeds
            .iter()
            .any(|s| decode_blob_ack_response(s).is_ok())
    );
    assert!(sql_blob_seeds.iter().any(|s| matches!(
        decode_blob_ack_response(s),
        Err(tearleads_engine::blobs::BlobError::StorageFull(_))
    )));
    assert!(sql_blob_seeds.iter().any(|s| decode_sql_request(s).is_ok()));
    assert!(
        sql_blob_seeds
            .iter()
            .any(|s| decode_blob_request(s).is_ok())
    );

    let (_, native_seeds) = parse_seed_file(&dir.join("native-sync-abi-json.hex"));
    assert!(
        native_seeds
            .iter()
            .any(|s| parse_native_sync_config_json(s).is_ok())
    );
    assert!(native_seeds.iter().any(|s| matches!(
        parse_background_sync_request_json(s),
        Ok(ParsedBackgroundSyncRequest::Drain { .. })
    )));
    assert!(native_seeds.iter().any(|s| matches!(
        parse_background_sync_request_json(s),
        Ok(ParsedBackgroundSyncRequest::ColdStart {
            has_credentials_proto: true,
            ..
        })
    )));
    assert!(native_seeds.iter().any(|s| {
        !organizations_refused_for_payment(HttpMethod::Get, 402, "https://api.example/x", s)
            .is_empty()
    }));
    assert!(native_seeds.iter().any(|s| {
        !organizations_refused_for_payment(
            HttpMethod::Post,
            200,
            "https://api.example/documents/pulls/query",
            s,
        )
        .is_empty()
    }));
}

#[test]
fn verify_phase4_intent_and_org_seed_variants() {
    let dir = seeds_dir();

    let (_, proto_seeds) = parse_seed_file(&dir.join("phase4-plain-intent-proto.hex"));
    assert!(proto_seeds.iter().any(|s| {
        s.first() == Some(&0)
            && RemoteOrgWorkflowRequest::decode(&s[1..])
                .is_ok_and(|r| r.operation != 0 && r.organization_id.as_deref() == Some("org-1"))
    }));
    assert!(proto_seeds.iter().any(|s| {
        s.first() == Some(&1)
            && RemoteContainerMutationRequest::decode(&s[1..])
                .is_ok_and(|r| r.operation != 0 && r.container_id.as_deref() == Some("c-1"))
    }));
    assert!(proto_seeds.iter().any(|s| {
        s.first() == Some(&4)
            && RelinkDocumentRequest::decode(&s[1..])
                .is_ok_and(|r| r.local_id.as_deref() == Some("doc-1"))
    }));
    assert!(proto_seeds.iter().any(|s| {
        s.first() == Some(&7)
            && MoveContainerRequest::decode(&s[1..])
                .is_ok_and(|r| r.container_id == "c-1" && r.target_parent_id == "p-2")
    }));

    let (_, org_purge_seeds) = parse_seed_file(&dir.join("phase4-org-read-model-and-purge.hex"));
    assert!(org_purge_seeds.iter().any(|s| {
        core::str::from_utf8(s).is_ok_and(|t| {
            serde_json::from_str::<serde_json::Value>(t)
                .ok()
                .and_then(|v| parse_org_read_model_page(&v, "org-fuzz").ok())
                .is_some()
        })
    }));
    assert!(org_purge_seeds.iter().any(|s| {
        core::str::from_utf8(s)
            .is_ok_and(|t| PurgeSelection::resume(t, "folder-root", false).is_ok())
    }));
    assert!(org_purge_seeds.iter().any(|s| {
        core::str::from_utf8(s)
            .is_ok_and(|t| PurgeSelection::resume(t, "folder-root", true).is_ok())
    }));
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
