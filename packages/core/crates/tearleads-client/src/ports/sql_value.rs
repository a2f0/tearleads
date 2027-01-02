//! A value that goes into or comes out of SQLite, and what becomes one.

/// Typed SQL parameter or column value crossing [`StoragePort`](super::StoragePort).
#[derive(Debug, Clone, PartialEq)]
pub enum SqlValue {
    /// SQL `NULL`.
    Null,
    /// 64-bit signed integer.
    Integer(i64),
    /// 64-bit floating-point number.
    Real(f64),
    /// UTF-8 text.
    Text(String),
    /// Raw binary blob.
    Blob(Vec<u8>),
}

impl SqlValue {
    /// Human-readable SQLite type tag for diagnostics without formatting column contents.
    #[must_use]
    pub const fn kind_name(value: Option<&Self>) -> &'static str {
        match value {
            None => "missing",
            Some(Self::Null) => "NULL",
            Some(Self::Integer(_)) => "INTEGER",
            Some(Self::Real(_)) => "REAL",
            Some(Self::Text(_)) => "TEXT",
            Some(Self::Blob(_)) => "BLOB",
        }
    }
}

impl From<String> for SqlValue {
    fn from(text: String) -> Self {
        Self::Text(text)
    }
}

impl From<&str> for SqlValue {
    #[inline(never)]
    fn from(text: &str) -> Self {
        Self::Text(text.to_owned())
    }
}

macro_rules! integers {
    ($($number:ty),+) => {$(
        impl From<$number> for SqlValue {
            fn from(number: $number) -> Self {
                Self::Integer(i64::from(number))
            }
        }
    )+};
}

// SQLite has no booleans: they are 0 or 1.
integers!(i64, i32, u32, bool);

/// `None` is `NULL`.
impl<T: Into<Self>> From<Option<T>> for SqlValue {
    #[inline(never)]
    fn from(value: Option<T>) -> Self {
        value.map_or(Self::Null, Into::into)
    }
}

impl<T: Clone + Into<Self>> From<&T> for SqlValue {
    #[inline(never)]
    fn from(value: &T) -> Self {
        value.clone().into()
    }
}

/// Binds each value in order, as the `From` of [`SqlValue`] for its type says.
#[macro_export]
macro_rules! binds {
    ($($value:expr),* $(,)?) => {
        vec![$($crate::ports::SqlValue::from($value)),*]
    };
}

#[cfg(test)]
mod tests {
    use super::SqlValue;

    #[test]
    fn each_type_becomes_the_value_that_sqlite_stores_for_it() {
        let text = || "text".to_owned();
        let stored = SqlValue::Text(text());
        for value in [
            SqlValue::from(text()),
            SqlValue::from(&text()),
            SqlValue::from("text"),
            SqlValue::from(Some("text")),
            SqlValue::from(&Some(text())),
        ] {
            assert_eq!(value, stored);
        }
        for (value, number) in [
            (SqlValue::from(i64::MIN), i64::MIN),
            (SqlValue::from(u32::MAX), 4_294_967_295),
            (SqlValue::from(-1_i32), -1),
            (SqlValue::from(&Some(7_i64)), 7),
            (SqlValue::from(true), 1),
            (SqlValue::from(&false), 0),
        ] {
            assert_eq!(value, SqlValue::Integer(number));
        }
        assert_eq!(SqlValue::from(None::<&str>), SqlValue::Null);
        assert_eq!(SqlValue::from(&None::<i64>), SqlValue::Null);
    }
}
