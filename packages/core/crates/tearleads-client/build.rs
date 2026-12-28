//! Generates `avatar_gallery_slot` and `AVATAR_GALLERY_SLOTS` from the shared
//! `avatar-gallery-slots.json` registry so Rust projectors and TypeScript
//! `@tearleads/app-domain` definitions share one canonical source of truth.

use std::collections::BTreeMap;
use std::env;
use std::fmt::Write as _;
use std::fs;
use std::path::PathBuf;

fn is_valid_token(value: &str) -> bool {
    !value.is_empty()
        && value.bytes().all(|byte| {
            byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'-' || byte == b'_'
        })
}

fn read_json_string(bytes: &[u8], pos: &mut usize) -> Result<String, String> {
    if bytes.get(*pos) != Some(&b'"') {
        return Err(format!("expected '\"' at byte offset {}", *pos));
    }
    *pos += 1;
    let mut out = String::new();
    while let Some(&byte) = bytes.get(*pos) {
        *pos += 1;
        if byte == b'"' {
            return Ok(out);
        }
        if byte == b'\\' || byte < 0x20 || !byte.is_ascii() {
            return Err(format!(
                "unsupported escape or non-ASCII byte in avatar-gallery-slots.json at offset {}",
                *pos
            ));
        }
        out.push(char::from(byte));
    }
    Err("unterminated JSON string in avatar-gallery-slots.json".to_owned())
}

fn skip_ws(bytes: &[u8], pos: &mut usize) {
    while matches!(bytes.get(*pos), Some(b' ' | b'\n' | b'\r' | b'\t')) {
        *pos += 1;
    }
}

fn parse_flat_string_map(raw: &str) -> Result<Vec<(String, String)>, String> {
    let bytes = raw.as_bytes();
    let mut pos = 0_usize;
    skip_ws(bytes, &mut pos);
    if bytes.get(pos) != Some(&b'{') {
        return Err("avatar-gallery-slots.json must be a JSON object".to_owned());
    }
    pos += 1;
    let mut entries = Vec::new();
    skip_ws(bytes, &mut pos);
    if bytes.get(pos) == Some(&b'}') {
        return Err("avatar-gallery-slots.json must not be empty".to_owned());
    }
    loop {
        skip_ws(bytes, &mut pos);
        let key = read_json_string(bytes, &mut pos)?;
        skip_ws(bytes, &mut pos);
        if bytes.get(pos) != Some(&b':') {
            return Err(format!("expected ':' after key '{key}'"));
        }
        pos += 1;
        skip_ws(bytes, &mut pos);
        let value = read_json_string(bytes, &mut pos)?;
        if !is_valid_token(&key) || !is_valid_token(&value) {
            return Err(format!(
                "invalid avatar gallery entry '{key}': '{value}' (expected lowercase ASCII, digits, hyphens, or underscores)"
            ));
        }
        if let Some((prev_key, _)) = entries.last()
            && *prev_key >= key
        {
            return Err(format!(
                "avatar-gallery-slots.json keys must be strictly sorted and unique ('{prev_key}' before '{key}')"
            ));
        }
        skip_ws(bytes, &mut pos);
        let done = match bytes.get(pos) {
            Some(b',') => {
                pos += 1;
                false
            }
            Some(b'}') => {
                pos += 1;
                true
            }
            _ => return Err(format!("expected ',' or '}}' after entry '{key}'")),
        };
        entries.push((key, value));
        if done {
            break;
        }
    }
    skip_ws(bytes, &mut pos);
    if pos != bytes.len() {
        return Err(
            "trailing characters after JSON object in avatar-gallery-slots.json".to_owned(),
        );
    }
    if entries.is_empty() {
        return Err("avatar-gallery-slots.json must not be empty".to_owned());
    }
    Ok(entries)
}

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let manifest_dir = PathBuf::from(env::var("CARGO_MANIFEST_DIR")?);
    let registry_path = manifest_dir.join("avatar-gallery-slots.json");
    #[allow(clippy::print_stdout)]
    {
        println!("cargo:rerun-if-changed={}", registry_path.display());
    }

    let raw = fs::read_to_string(&registry_path)?;
    let entries = parse_flat_string_map(&raw)?;

    let mut generated = String::from(
        "// @generated from packages/core/crates/tearleads-client/avatar-gallery-slots.json by build.rs.\n\n",
    );
    generated.push_str(
        "/// Canonical `(document_kind, gallery_slot_id)` pairs from `avatar-gallery-slots.json`.\n",
    );
    generated.push_str("#[cfg(test)]\n");
    generated.push_str("pub(crate) const AVATAR_GALLERY_SLOTS: &[(&str, &str)] = &[\n");
    for (kind, slot) in &entries {
        let _ = writeln!(generated, "    ({kind:?}, {slot:?}),");
    }
    generated.push_str("];\n\n");
    generated.push_str(
        "/// The gallery slot whose photos a document kind may choose as its avatar;\n\
         /// `None` for kinds without a photo gallery. Generated from\n\
         /// `avatar-gallery-slots.json`, which `@tearleads/core` also exports to\n\
         /// `@tearleads/app-domain`.\n\
         #[must_use]\n\
         pub fn avatar_gallery_slot(document_kind: &str) -> Option<&'static str> {\n\
         \x20   match document_kind {\n",
    );
    let mut kinds_by_slot: BTreeMap<&str, Vec<&str>> = BTreeMap::new();
    for (kind, slot) in &entries {
        kinds_by_slot
            .entry(slot.as_str())
            .or_default()
            .push(kind.as_str());
    }
    for (slot, kinds) in kinds_by_slot {
        let pattern = kinds
            .iter()
            .map(|kind| format!("{kind:?}"))
            .collect::<Vec<_>>()
            .join(" | ");
        let _ = writeln!(generated, "        {pattern} => Some({slot:?}),");
    }
    generated.push_str("        _ => None,\n    }\n}\n");

    let out_dir = PathBuf::from(env::var("OUT_DIR")?);
    fs::write(out_dir.join("avatar_gallery_slots.rs"), generated)?;
    Ok(())
}
