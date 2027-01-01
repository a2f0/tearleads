//! Reads the vectors the TypeScript recorded, for tests that build a request
//! from one. A vector is a line of JSON: its `name`, its `args`, and in `ok`
//! what was answered.

use crate::canonical::{CanonicalJson, CanonicalObject, parse_canonical_json};

/// The line of the vector of `file` named `name`.
pub(crate) fn vector<'f>(file: &'f str, name: &str) -> &'f str {
    file.lines()
        .find(|line| line.starts_with(&format!(r#"{{"name":"{name}","#)))
        .unwrap_or_else(|| panic!("no vector {name}"))
}

/// Runs `read` on the arguments of the vector of `file` named `name`.
pub(crate) fn with_arguments<T>(
    file: &str,
    name: &str,
    read: impl Fn(&CanonicalObject<'_>) -> T,
) -> T {
    let parsed = parse_canonical_json(vector(file, name)).unwrap();
    let vector = parsed.as_object().unwrap();
    read(vector.get("args").unwrap().as_object().unwrap())
}

/// The JSON of `object[key]`, which is `null` where it holds none.
pub(crate) fn text(object: &CanonicalObject<'_>, key: &str) -> String {
    object
        .get(key)
        .map_or_else(|| "null".to_owned(), CanonicalJson::to_canonical_string)
}

/// The JSON of the value at `path` of `json`.
pub(crate) fn at(json: &str, path: &[&str]) -> String {
    let parsed = parse_canonical_json(json).unwrap();
    let mut value: &CanonicalJson<'_> = &parsed;
    for key in path {
        value = value.as_object().unwrap().get(key).unwrap();
    }
    value.to_canonical_string()
}

/// A vector's answer, which it records as a string of canonical JSON.
pub(crate) fn recorded(line: &str) -> String {
    let answer = at(line, &["ok"]);
    let answer = parse_canonical_json(&answer).unwrap();
    answer.as_str().unwrap().to_owned()
}
