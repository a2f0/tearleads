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
