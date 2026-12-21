//! Compact, infallible `serde_json::Value` constructors for WASM size efficiency.
//!
//! `serde_json::json!({ ... })` expands every field into `serde_json::to_value(&expr).unwrap()`
//! plus inline `String::from(key)` and `Map::insert`, pulling in generic
//! `serde_json::value::Serializer` monomorphizations and per-field panic branches.
//! [`json_obj!`] and [`json_arr!`] insert fields directly into a `Map`/`Vec`
//! through shared `#[inline(never)]` helpers with zero fallible serialization,
//! zero temporary stack arrays, and zero `dyn` vtables.

use serde_json::{Map, Value};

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
    (i32, |v, m, k| insert_i64(m, k, i64::from(v))),
    (i64, |v, m, k| insert_i64(m, k, v)),
    (u8, |v, m, k| insert_u64(m, k, u64::from(v))),
    (u16, |v, m, k| insert_u64(m, k, u64::from(v))),
    (u32, |v, m, k| insert_u64(m, k, u64::from(v))),
    (u64, |v, m, k| insert_u64(m, k, v)),
    (usize, |v, m, k| insert_u64(m, k, v as u64)),
    (Option<&str>, |v, m, k| insert_opt_str(m, k, v)),
    (Option<String>, |v, m, k| insert_opt_owned_str(m, k, v)),
    (&Option<String>, |v, m, k| insert_opt_str(m, k, v.as_deref())),
    (Option<i64>, |v, m, k| insert_opt_i64(m, k, v)),
    (Option<u64>, |v, m, k| insert_opt_u64(m, k, v)),
    (Option<u32>, |v, m, k| insert_opt_u64(m, k, v.map(u64::from))),
    (Option<i32>, |v, m, k| insert_opt_i64(m, k, v.map(i64::from))),
    (Option<usize>, |v, m, k| insert_opt_u64(m, k, v.map(|n| n as u64))),
    (Option<bool>, |v, m, k| insert_opt_bool(m, k, v)),
    (Option<Value>, |v, m, k| insert_value(m, k, v.unwrap_or(Value::Null))),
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
    (Map<String, Value>, |v, m, k| insert_value(m, k, Value::Object(v))),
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
    (u64, |v, out| out.push(Value::from(v))),
    (bool, |v, out| out.push(Value::Bool(v))),
    (&bool, |v, out| out.push(Value::Bool(*v))),
    (Vec<Value>, |v, out| out.push(Value::Array(v))),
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
}
