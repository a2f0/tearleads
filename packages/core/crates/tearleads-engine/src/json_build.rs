//! Compact, infallible `serde_json::Value` constructors for WASM size efficiency.
//!
//! `serde_json::json!({ ... })` expands every field into `serde_json::to_value(&expr).unwrap()`
//! plus inline `String::from(key)` and `Map::insert`, pulling in generic
//! `serde_json::value::Serializer` monomorphizations and per-field panic branches.
//! [`json_obj!`] and [`json_arr!`] insert fields directly into a `Map`/`Vec`
//! through shared `#[inline(never)]` helpers with zero fallible serialization,
//! zero temporary stack arrays, and zero `dyn` vtables.

use serde_json::{Map, Value};

/// Parses a UTF-8 JSON byte slice into a [`Value`] through `serde_json::from_str`,
/// avoiding a duplicate `serde_json::read::SliceRead` deserializer instantiation
/// in WASM bundles.
///
/// # Errors
/// Returns an error string if `bytes` is not valid UTF-8 or valid JSON.
#[inline(never)]
pub fn parse_json_slice(bytes: &[u8]) -> Result<Value, String> {
    let text = std::str::from_utf8(bytes).map_err(|err| err.to_string())?;
    serde_json::from_str(text).map_err(|err| err.to_string())
}

#[inline(never)]
fn insert_value(map: &mut Map<String, Value>, key: &str, value: Value) {
    let _ = map.insert(key.to_owned(), value);
}

#[inline(never)]
fn insert_value_ref(map: &mut Map<String, Value>, key: &str, value: &Value) {
    let _ = map.insert(key.to_owned(), value.clone());
}

#[inline(never)]
fn insert_str(map: &mut Map<String, Value>, key: &str, value: &str) {
    let _ = map.insert(key.to_owned(), Value::String(value.to_owned()));
}

#[inline(never)]
fn insert_owned_str(map: &mut Map<String, Value>, key: &str, value: String) {
    let _ = map.insert(key.to_owned(), Value::String(value));
}

#[inline(never)]
fn insert_opt_str(map: &mut Map<String, Value>, key: &str, value: Option<&str>) {
    let v = match value {
        Some(text) => Value::String(text.to_owned()),
        None => Value::Null,
    };
    let _ = map.insert(key.to_owned(), v);
}

#[inline(never)]
fn insert_opt_owned_str(map: &mut Map<String, Value>, key: &str, value: Option<String>) {
    let v = match value {
        Some(text) => Value::String(text),
        None => Value::Null,
    };
    let _ = map.insert(key.to_owned(), v);
}

#[inline(never)]
fn insert_bool(map: &mut Map<String, Value>, key: &str, value: bool) {
    let _ = map.insert(key.to_owned(), Value::Bool(value));
}

#[inline(never)]
fn insert_opt_bool(map: &mut Map<String, Value>, key: &str, value: Option<bool>) {
    let v = match value {
        Some(b) => Value::Bool(b),
        None => Value::Null,
    };
    let _ = map.insert(key.to_owned(), v);
}

#[inline(never)]
fn insert_i64(map: &mut Map<String, Value>, key: &str, value: i64) {
    let _ = map.insert(key.to_owned(), Value::from(value));
}

#[inline(never)]
fn insert_u64(map: &mut Map<String, Value>, key: &str, value: u64) {
    let _ = map.insert(key.to_owned(), Value::from(value));
}

#[inline(never)]
fn insert_opt_i64(map: &mut Map<String, Value>, key: &str, value: Option<i64>) {
    let v = match value {
        Some(n) => Value::from(n),
        None => Value::Null,
    };
    let _ = map.insert(key.to_owned(), v);
}

#[inline(never)]
fn insert_opt_u64(map: &mut Map<String, Value>, key: &str, value: Option<u64>) {
    let v = match value {
        Some(n) => Value::from(n),
        None => Value::Null,
    };
    let _ = map.insert(key.to_owned(), v);
}

#[inline(never)]
fn insert_str_slice(map: &mut Map<String, Value>, key: &str, values: &[String]) {
    let _ = map.insert(
        key.to_owned(),
        Value::Array(values.iter().cloned().map(Value::String).collect()),
    );
}

#[inline(never)]
fn insert_str_vec(map: &mut Map<String, Value>, key: &str, values: Vec<String>) {
    let _ = map.insert(
        key.to_owned(),
        Value::Array(values.into_iter().map(Value::String).collect()),
    );
}

#[inline(never)]
fn insert_ref_str_slice(map: &mut Map<String, Value>, key: &str, values: &[&str]) {
    let _ = map.insert(
        key.to_owned(),
        Value::Array(
            values
                .iter()
                .map(|s| Value::String((*s).to_owned()))
                .collect(),
        ),
    );
}

#[inline(never)]
fn insert_str_set(
    map: &mut Map<String, Value>,
    key: &str,
    values: &tearleads_core::canonical::StringSet,
) {
    let _ = map.insert(
        key.to_owned(),
        Value::Array(values.iter().cloned().map(Value::String).collect()),
    );
}

#[inline(never)]
fn insert_opt_str_slice(map: &mut Map<String, Value>, key: &str, values: Option<&[String]>) {
    match values {
        Some(items) => insert_str_slice(map, key, items),
        None => insert_value(map, key, Value::Null),
    }
}

#[inline(never)]
fn insert_opt_str_vec(map: &mut Map<String, Value>, key: &str, values: Option<Vec<String>>) {
    match values {
        Some(items) => insert_str_vec(map, key, items),
        None => insert_value(map, key, Value::Null),
    }
}

#[inline(never)]
fn insert_f64(map: &mut Map<String, Value>, key: &str, value: f64) {
    let v = serde_json::Number::from_f64(value).map_or(Value::Null, Value::Number);
    let _ = map.insert(key.to_owned(), v);
}

#[inline(never)]
fn insert_opt_f64(map: &mut Map<String, Value>, key: &str, value: Option<f64>) {
    let v = value
        .and_then(serde_json::Number::from_f64)
        .map_or(Value::Null, Value::Number);
    let _ = map.insert(key.to_owned(), v);
}

#[inline(never)]
fn insert_usize_slice(map: &mut Map<String, Value>, key: &str, values: &[usize]) {
    let _ = map.insert(
        key.to_owned(),
        Value::Array(values.iter().map(|&n| Value::from(n as u64)).collect()),
    );
}

#[inline(never)]
fn insert_usize_matrix(map: &mut Map<String, Value>, key: &str, values: &[Vec<usize>]) {
    let _ = map.insert(
        key.to_owned(),
        Value::Array(
            values
                .iter()
                .map(|row| Value::Array(row.iter().map(|&n| Value::from(n as u64)).collect()))
                .collect(),
        ),
    );
}

#[inline(never)]
fn insert_map_ref(map: &mut Map<String, Value>, key: &str, value: &Map<String, Value>) {
    let _ = map.insert(key.to_owned(), Value::Object(value.clone()));
}

#[inline(never)]
fn insert_val_slice(map: &mut Map<String, Value>, key: &str, values: &[Value]) {
    let _ = map.insert(key.to_owned(), Value::Array(values.to_vec()));
}

#[inline(never)]
fn push_str(out: &mut Vec<Value>, value: &str) {
    out.push(Value::String(value.to_owned()));
}

#[inline(never)]
fn push_value_ref(out: &mut Vec<Value>, value: &Value) {
    out.push(value.clone());
}

/// Inserts a value directly into a JSON object map without invoking
/// `serde_json::to_value` / `serde::Serialize`.
pub trait InsertJsonField {
    /// Inserts `self` under `key` in `map`.
    fn insert_json_field(self, map: &mut Map<String, Value>, key: &str);
}

macro_rules! impl_insert_json {
    ($(($ty:ty, |$val:ident, $map:ident, $key:ident| $body:expr)),+ $(,)?) => {
        $(
            impl InsertJsonField for $ty {
                #[inline(never)]
                fn insert_json_field(self, $map: &mut Map<String, Value>, $key: &str) {
                    let $val = self;
                    $body
                }
            }
        )+
    };
}

impl_insert_json!(
    (Value, |v, m, k| insert_value(m, k, v)),
    (&Value, |v, m, k| insert_value_ref(m, k, v)),
    (String, |v, m, k| insert_owned_str(m, k, v)),
    (&String, |v, m, k| insert_str(m, k, v.as_str())),
    (&str, |v, m, k| insert_str(m, k, v)),
    (&&str, |v, m, k| insert_str(m, k, v)),
    (bool, |v, m, k| insert_bool(m, k, v)),
    (&bool, |v, m, k| insert_bool(m, k, *v)),
    (i32, |v, m, k| insert_i64(m, k, i64::from(v))),
    (&i32, |v, m, k| insert_i64(m, k, i64::from(*v))),
    (i64, |v, m, k| insert_i64(m, k, v)),
    (&i64, |v, m, k| insert_i64(m, k, *v)),
    (u8, |v, m, k| insert_u64(m, k, u64::from(v))),
    (u16, |v, m, k| insert_u64(m, k, u64::from(v))),
    (u32, |v, m, k| insert_u64(m, k, u64::from(v))),
    (&u32, |v, m, k| insert_u64(m, k, u64::from(*v))),
    (u64, |v, m, k| insert_u64(m, k, v)),
    (&u64, |v, m, k| insert_u64(m, k, *v)),
    (usize, |v, m, k| insert_u64(m, k, v as u64)),
    (&usize, |v, m, k| insert_u64(m, k, *v as u64)),
    (f64, |v, m, k| insert_f64(m, k, v)),
    (&f64, |v, m, k| insert_f64(m, k, *v)),
    (Option<f64>, |v, m, k| insert_opt_f64(m, k, v)),
    (&Option<f64>, |v, m, k| insert_opt_f64(m, k, *v)),
    (Option<&str>, |v, m, k| insert_opt_str(m, k, v)),
    (Option<&String>, |v, m, k| insert_opt_str(m, k, v.map(String::as_str))),
    (Option<String>, |v, m, k| insert_opt_owned_str(m, k, v)),
    (&Option<String>, |v, m, k| insert_opt_str(m, k, v.as_deref())),
    (Option<Vec<String>>, |v, m, k| insert_opt_str_vec(m, k, v)),
    (&Option<Vec<String>>, |v, m, k| insert_opt_str_slice(m, k, v.as_deref())),
    (Option<&Vec<String>>, |v, m, k| insert_opt_str_slice(m, k, v.map(Vec::as_slice))),
    (Option<Vec<Value>>, |v, m, k| insert_value(m, k, v.map_or(Value::Null, Value::Array))),
    (&Option<Vec<Value>>, |v, m, k| match v {
        Some(items) => insert_val_slice(m, k, items.as_slice()),
        None => insert_value(m, k, Value::Null),
    }),
    (Option<i64>, |v, m, k| insert_opt_i64(m, k, v)),
    (&Option<i64>, |v, m, k| insert_opt_i64(m, k, *v)),
    (Option<u64>, |v, m, k| insert_opt_u64(m, k, v)),
    (&Option<u64>, |v, m, k| insert_opt_u64(m, k, *v)),
    (Option<u32>, |v, m, k| insert_opt_u64(m, k, v.map(u64::from))),
    (&Option<u32>, |v, m, k| insert_opt_u64(m, k, v.map(u64::from))),
    (Option<i32>, |v, m, k| insert_opt_i64(m, k, v.map(i64::from))),
    (&Option<i32>, |v, m, k| insert_opt_i64(m, k, v.map(i64::from))),
    (Option<usize>, |v, m, k| insert_opt_u64(m, k, v.map(|n| n as u64))),
    (&Option<usize>, |v, m, k| insert_opt_u64(m, k, v.map(|n| n as u64))),
    (Option<bool>, |v, m, k| insert_opt_bool(m, k, v)),
    (&Option<bool>, |v, m, k| insert_opt_bool(m, k, *v)),
    (Option<Value>, |v, m, k| insert_value(m, k, v.unwrap_or(Value::Null))),
    (&Option<Value>, |v, m, k| match v {
        Some(inner) => insert_value_ref(m, k, inner),
        None => insert_value(m, k, Value::Null),
    }),
    (Option<&Value>, |v, m, k| match v {
        Some(inner) => insert_value_ref(m, k, inner),
        None => insert_value(m, k, Value::Null),
    }),
    (Vec<Value>, |v, m, k| insert_value(m, k, Value::Array(v))),
    (&[Value], |v, m, k| insert_val_slice(m, k, v)),
    (&Vec<Value>, |v, m, k| insert_val_slice(m, k, v.as_slice())),
    (Vec<String>, |v, m, k| insert_str_vec(m, k, v)),
    (&[String], |v, m, k| insert_str_slice(m, k, v)),
    (&Vec<String>, |v, m, k| insert_str_slice(m, k, v.as_slice())),
    (Vec<&str>, |v, m, k| insert_ref_str_slice(m, k, v.as_slice())),
    (&[&str], |v, m, k| insert_ref_str_slice(m, k, v)),
    (Vec<usize>, |v, m, k| insert_usize_slice(m, k, v.as_slice())),
    (&Vec<usize>, |v, m, k| insert_usize_slice(m, k, v.as_slice())),
    (Vec<Vec<usize>>, |v, m, k| insert_usize_matrix(m, k, v.as_slice())),
    (&Vec<Vec<usize>>, |v, m, k| insert_usize_matrix(m, k, v.as_slice())),
    (&tearleads_core::canonical::StringSet, |v, m, k| insert_str_set(m, k, v)),
    (Map<String, Value>, |v, m, k| insert_value(m, k, Value::Object(v))),
    (&Map<String, Value>, |v, m, k| insert_map_ref(m, k, v)),
);

/// Appends an element directly into a JSON array without invoking `serde::Serialize`.
pub trait PushJsonItem {
    /// Pushes `self` onto `out`.
    fn push_json_item(self, out: &mut Vec<Value>);
}

macro_rules! impl_push_json {
    ($(($ty:ty, |$val:ident, $out:ident| $body:expr)),+ $(,)?) => {
        $(
            impl PushJsonItem for $ty {
                #[inline(never)]
                fn push_json_item(self, $out: &mut Vec<Value>) {
                    let $val = self;
                    $body
                }
            }
        )+
    };
}

impl_push_json!(
    (Value, |v, out| out.push(v)),
    (&Value, |v, out| push_value_ref(out, v)),
    (String, |v, out| out.push(Value::String(v))),
    (&String, |v, out| push_str(out, v.as_str())),
    (&str, |v, out| push_str(out, v)),
    (i32, |v, out| out.push(Value::from(v))),
    (i64, |v, out| out.push(Value::from(v))),
    (u32, |v, out| out.push(Value::from(v))),
    (u64, |v, out| out.push(Value::from(v))),
    (usize, |v, out| out.push(Value::from(v as u64))),
    (bool, |v, out| out.push(Value::Bool(v))),
    (&bool, |v, out| out.push(Value::Bool(*v))),
    (Vec<Value>, |v, out| out.push(Value::Array(v))),
    (Map<String, Value>, |v, out| out.push(Value::Object(v))),
);

/// Constructs a `serde_json::Value::Object` by inserting each field directly
/// through [`InsertJsonField`].
#[macro_export]
macro_rules! json_obj {
    () => {
        ::serde_json::Value::Object(::serde_json::Map::new())
    };
    ($($key:literal : $value:expr),+ $(,)?) => {{
        let mut __map = ::serde_json::Map::new();
        $(
            $crate::json_build::InsertJsonField::insert_json_field($value, &mut __map, $key);
        )+
        ::serde_json::Value::Object(__map)
    }};
}

/// Constructs a `serde_json::Value::Array` by pushing each item directly
/// through [`PushJsonItem`].
#[macro_export]
macro_rules! json_arr {
    () => {
        ::serde_json::Value::Array(::std::vec::Vec::new())
    };
    ($($value:expr),+ $(,)?) => {{
        let mut __out = ::std::vec::Vec::new();
        $(
            $crate::json_build::PushJsonItem::push_json_item($value, &mut __out);
        )+
        ::serde_json::Value::Array(__out)
    }};
}

#[cfg(test)]
mod tests {
    use serde_json::{Value, json};

    #[test]
    fn json_obj_and_arr_match_serde_json_macro() {
        let owned = "hello".to_owned();
        let opt_some: Option<String> = Some("yes".to_owned());
        let opt_none: Option<&str> = None;
        let strings = vec!["a".to_owned(), "b".to_owned()];
        let built = json_obj! {
            "s": &owned,
            "o1": &opt_some,
            "o2": opt_none,
            "n": 1,
            "b": true,
            "list": &strings,
            "arr": json_arr![1, "two", Value::Null],
            "empty": json_arr![],
            "nested": json_obj! { "k": "v" },
        };
        let expected = json!({
            "s": "hello",
            "o1": "yes",
            "o2": null,
            "n": 1,
            "b": true,
            "list": ["a", "b"],
            "arr": [1, "two", null],
            "empty": [],
            "nested": { "k": "v" },
        });
        assert_eq!(built, expected);
    }

    #[test]
    fn parse_json_slice_and_extended_field_impls() {
        let mut set = tearleads_core::canonical::StringSet::new();
        let _ = set.insert("b".to_owned());
        let _ = set.insert("a".to_owned());
        let built = json_obj! {
            "set": &set,
            "finite": 2.5_f64,
            "nan": f64::NAN,
            "optFinite": Some(1.25_f64),
            "optInf": Some(f64::INFINITY),
            "optNone": Option::<f64>::None,
            "flat": vec![1_usize, 2],
            "nested": vec![vec![0_usize], vec![1, 2]],
        };
        assert_eq!(
            built,
            json!({
                "set": ["a", "b"],
                "finite": 2.5,
                "nan": null,
                "optFinite": 1.25,
                "optInf": null,
                "optNone": null,
                "flat": [1, 2],
                "nested": [[0], [1, 2]],
            })
        );
        assert_eq!(
            super::parse_json_slice(br#"{"ok":true}"#),
            Ok(json!({"ok": true}))
        );
        assert!(super::parse_json_slice(&[0xff, 0xfe]).is_err());
        assert!(super::parse_json_slice(b"{bad").is_err());
    }
}
