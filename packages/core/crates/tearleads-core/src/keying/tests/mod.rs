//! The keying foundation held to the TypeScript it mirrors.
//!
//! Each test replays a vector file `@tearleads/crypto` recorded from its
//! readers, serializer, and encodings, through their mirrors here.

mod artifacts;
mod encodings;
mod guard;
mod readers;
mod values;

use tearleads_proto::v1 as proto;

use super::vectors::Arguments;
use super::{Draft, read_artifact};
use crate::CoreError;
use crate::canonical::{CanonicalJson, parse_canonical_json};
use crate::encode_lower_hex;

fn hex<'t>(digest: [u8; 32]) -> Draft<'t> {
    encode_lower_hex(&digest).into()
}

/// The record, key, and label a record reader's vector gives it.
fn field(args: Arguments<'_>) -> (super::JsRecord<'_>, &str, &str) {
    (args.record("record"), args.text("key"), args.text("label"))
}

/// The code units of the string a stand-in stands for when each `U+FFFD` in
/// it was a lone surrogate.
fn lone_surrogates(stand_in: &str) -> Vec<u8> {
    stand_in
        .encode_utf16()
        .map(|unit| if unit == 0xfffd { 0xd800 } else { unit })
        .flat_map(u16::to_be_bytes)
        .collect()
}

/// The string `json` holds at `path`, if it holds one there.
fn string_at(json: &str, path: &[&str]) -> Option<String> {
    let parsed = parse_canonical_json(json).ok()?;
    let mut value = &parsed;
    for segment in path {
        value = match value {
            CanonicalJson::Object(object) => object.get(segment)?,
            CanonicalJson::Array(items) => items.get(segment.parse::<usize>().ok()?)?,
            _ => return None,
        };
    }
    value.as_str().map(str::to_owned)
}

/// An artifact with `notes`. A note of a string with a lone surrogate
/// carries the code units its stand-in in `json` stands for.
fn artifact(json: &str, notes: &[(&[&str], proto::JsValueKind)]) -> proto::ArtifactJson {
    proto::ArtifactJson {
        json: json.to_owned(),
        notes: notes
            .iter()
            .map(|(path, kind)| proto::JsValueNote {
                path: path.iter().map(|segment| (*segment).to_owned()).collect(),
                kind: (*kind).into(),
                utf16: (*kind == proto::JsValueKind::IllFormedString)
                    .then(|| string_at(json, path))
                    .flatten()
                    .map(|stand_in| lone_surrogates(&stand_in))
                    .unwrap_or_default(),
            })
            .collect(),
    }
}

fn malformed(artifact: Option<&proto::ArtifactJson>) -> String {
    match read_artifact(artifact, "state", |_| Ok(())) {
        Err(CoreError::InvalidArgument(message)) => message,
        other => panic!("expected a malformed request, got {other:?}"),
    }
}

/// `depth` arrays, one inside the other, around `leaf`.
fn nested(depth: usize, leaf: &str) -> String {
    format!("{}{leaf}{}", "[".repeat(depth), "]".repeat(depth))
}
