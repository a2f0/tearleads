#![allow(clippy::unwrap_used)]

use std::collections::BTreeSet;
use std::fs;
use std::path::{Path, PathBuf};

fn collect_rs_files(dir: &Path, out: &mut Vec<PathBuf>) {
    for entry in fs::read_dir(dir).unwrap() {
        let path = entry.unwrap().path();
        if path.is_dir() {
            collect_rs_files(&path, out);
        } else if path.extension().and_then(|ext| ext.to_str()) == Some("rs") {
            out.push(path);
        }
    }
}

#[test]
fn native_abi_manifest_covers_every_exported_c_symbol() {
    let src_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("src");
    let mut files = Vec::new();
    collect_rs_files(&src_dir, &mut files);

    let mut exported = BTreeSet::new();
    for path in files {
        let source = fs::read_to_string(&path).unwrap();
        let mut saw_no_mangle = false;
        for line in source.lines() {
            let trimmed = line.trim();
            if trimmed.starts_with("#[") && trimmed.contains("no_mangle") {
                saw_no_mangle = true;
                continue;
            }
            if !saw_no_mangle {
                continue;
            }
            if let Some((_, after_fn)) = trimmed.split_once("fn ") {
                if let Some(name) = after_fn.split('(').next() {
                    let sym = name.trim();
                    if !sym.is_empty() {
                        exported.insert(sym.to_owned());
                    }
                }
                saw_no_mangle = false;
            }
        }
    }
    let manifested: BTreeSet<String> = crate::NATIVE_ABI_SYMBOL_NAMES
        .iter()
        .map(|name| (*name).to_owned())
        .collect();
    assert_eq!(
        exported, manifested,
        "Rust `no_mangle` symbols in tearleads-native must match packages/core/native-abi.json 1-for-1"
    );
}
