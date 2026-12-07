//! JSON text as `JSON.stringify` writes an object literal: its properties in
//! the order they were written, which is not the canonical order.
//!
//! A principal state and the collections it commits to are hashed and signed
//! over such text, so the order of the properties is part of what is signed.

use crate::canonical::{CanonicalJson, CanonicalNumber};

/// Appends `text` as `JSON.stringify` quotes a well-formed string.
pub(super) fn push_string(out: &mut String, text: &str) {
    CanonicalJson::from(text).write_canonical(out);
}

/// Appends `number` as `JSON.stringify` writes one.
pub(super) fn push_number(out: &mut String, number: f64) {
    match CanonicalNumber::new(number) {
        Ok(number) => CanonicalJson::Number(number).write_canonical(out),
        // What `JSON.stringify` writes for negative zero and for a number
        // that is not finite. No reader here passes either on.
        Err(_) if number == 0.0 => out.push('0'),
        Err(_) => out.push_str("null"),
    }
}

/// An object being written, one property after another.
pub(super) struct ObjectText<'o> {
    out: &'o mut String,
    empty: bool,
}

impl<'o> ObjectText<'o> {
    /// Opens an object at the end of `out`.
    pub(super) fn open(out: &'o mut String) -> Self {
        out.push('{');
        Self { out, empty: true }
    }

    /// Writes the name of the next property. `key` needs no escaping.
    fn key(&mut self, key: &str) -> &mut String {
        if !self.empty {
            self.out.push(',');
        }
        self.empty = false;
        self.out.push('"');
        self.out.push_str(key);
        self.out.push_str("\":");
        self.out
    }

    /// A property that holds a string.
    pub(super) fn string(&mut self, key: &str, text: &str) -> &mut Self {
        push_string(self.key(key), text);
        self
    }

    /// A property that holds a number.
    pub(super) fn number(&mut self, key: &str, number: f64) -> &mut Self {
        push_number(self.key(key), number);
        self
    }

    /// A property that holds `null`.
    pub(super) fn null(&mut self, key: &str) -> &mut Self {
        self.key(key).push_str("null");
        self
    }

    /// A property whose value `write` appends.
    pub(super) fn value(&mut self, key: &str, write: impl FnOnce(&mut String)) -> &mut Self {
        write(self.key(key));
        self
    }

    /// Closes the object.
    pub(super) fn close(&mut self) {
        self.out.push('}');
    }
}
