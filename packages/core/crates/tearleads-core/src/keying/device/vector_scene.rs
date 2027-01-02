//! The scene the user device vectors are cases of, and what a replay needs
//! of it.
//!
//! `vectors/device/scene.jsonl` names each long string of a signed chain as a
//! blob (`@blob:<n>`) and each array and object as a part (`@part:<path>`),
//! and a vector spells them by name: a chain's keys and signatures are long,
//! and the vectors repeat them. [`spell_out`] puts each name's value back in
//! a vector file's text before the file is replayed.

use std::collections::HashMap;
use std::sync::OnceLock;

use crate::canonical::{CanonicalJson, parse_canonical_json};
use crate::keying::base64::decode_canonical_base64;
use crate::keying::vectors::{Arguments, replay};
use crate::keying::{Draft, JsValue, KeyingResult, Obligations};
use crate::pqc::ml_dsa87_verify;

const SCENE: &str = include_str!("../vectors/device/scene.jsonl");

/// Each name of the scene and the canonical JSON it stands for, which spells
/// what it holds by name in turn.
fn names() -> HashMap<String, String> {
    SCENE
        .lines()
        .filter(|line| !line.starts_with('#'))
        .map(|line| {
            let parsed = parse_canonical_json(line).expect(line);
            let entry = parsed.as_object().expect("a scene line is an object");
            let name = entry.get("name").and_then(|name| name.as_str());
            let value = entry.get("text").or_else(|| entry.get("part"));
            (
                name.expect("a scene line has a name").to_owned(),
                value
                    .expect("a scene line has a value")
                    .to_canonical_string(),
            )
        })
        .collect()
}

/// `text` as it appears inside a JSON string.
fn escaped(text: &str) -> String {
    text.replace('\\', "\\\\").replace('"', "\\\"")
}

/// `text` with each name between `quote` marks replaced by its value.
fn spell_out_quoted(names: &HashMap<String, String>, text: &str, quote: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    let open = format!("{quote}@");
    while let Some(start) = rest.find(&open) {
        let (before, from) = rest.split_at(start);
        out.push_str(before);
        let name_and_rest = &from[quote.len()..];
        let found = name_and_rest
            .find(quote)
            .and_then(|end| Some((names.get(&name_and_rest[..end])?, end)));
        if let Some((value, end)) = found {
            let value = spell_out_quoted(names, value, "\"");
            out.push_str(&if quote == "\"" {
                value
            } else {
                escaped(&value)
            });
            rest = &name_and_rest[end + quote.len()..];
        } else {
            out.push_str(quote);
            rest = name_and_rest;
        }
    }
    out.push_str(rest);
    out
}

/// A vector file's text with every name of the scene spelled out: in its
/// arguments, which are JSON, and in its answers, which are JSON in a string.
fn spell_out(file: &str) -> String {
    let names = names();
    let arguments = spell_out_quoted(&names, file, "\"");
    spell_out_quoted(&names, &arguments, "\\\"")
}

/// Replays a vector file that spells the scene by name. More than `count`
/// vectors must run, so that a file that was emptied does not pass.
pub(super) fn replay_scene(
    count: usize,
    file: &str,
    run: impl for<'t> Fn(&str, Arguments<'t>) -> KeyingResult<Draft<'t>>,
) {
    let ran = replay(&spell_out(file), run);
    assert!(ran > count, "{ran} vectors ran");
}

/// The canonical JSON of what the scene holds at `path`, such as
/// `bundles.0.link`, with every name spelled out.
pub(crate) fn scene_json(path: &str) -> String {
    static SCENE_JSON: OnceLock<String> = OnceLock::new();
    let scene = SCENE_JSON.get_or_init(|| spell_out("\"@part:scene\""));
    let parsed = parse_canonical_json(scene).expect("the scene is JSON");
    let mut value = &parsed;
    for segment in path.split('.') {
        value = match value {
            CanonicalJson::Object(object) => object.get(segment),
            CanonicalJson::Array(items) => items.get(segment.parse::<usize>().expect(path)),
            _ => None,
        }
        .unwrap_or_else(|| panic!("the scene has no {path}"));
    }
    value.to_canonical_string()
}

/// The bytes of a key or signature a vector spells in base64.
pub(super) fn bytes_of(value: JsValue<'_>) -> Vec<u8> {
    let text = value.as_string().expect("base64 text");
    decode_canonical_base64(text.as_str()).expect("canonical base64")
}

/// The count a vector gives as `name`, or zero if it gives none.
pub(super) fn count_or_zero(args: Arguments<'_>, name: &str) -> usize {
    if args.value(name).is_undefined() {
        0
    } else {
        args.count(name)
    }
}

/// What `@tearleads/crypto` makes of an answer that has obligations: the
/// refusal of the first signature that does not verify, and only then the
/// answer.
pub(super) fn settle<T>(obligations: &Obligations, answer: KeyingResult<T>) -> KeyingResult<T> {
    let refused = obligations.as_slice().iter().find(|obligation| {
        !ml_dsa87_verify(
            &obligation.signature,
            &obligation.message,
            &obligation.public_key,
            &[],
        )
    });
    match refused {
        Some(obligation) => Err(obligation.failure.clone()),
        None => answer,
    }
}
