//! The `Debug` of a struct that must not show everything it holds.

/// Implements `Debug` for a struct by listing what it shows. A field that is
/// not listed is not shown, so a new secret stays out of logs until somebody
/// adds it here.
///
/// - `name` shows the field.
/// - `name: "[REDACTED]"` shows the text in place of the field.
/// - `name = it.keys.len()` shows a value made from the struct, which goes by
///   the name given in front: `|it| Keyring { … }`.
/// - A final `..` says that there is more than what is shown.
///
/// ```
/// struct Login {
///     user_id: String,
///     password: String,
///     codes: Vec<String>,
///     attempts: u32,
/// }
///
/// tearleads_core::debug_fields! { |it| Login {
///     user_id, password: "[REDACTED]", codes = it.codes.len(), ..
/// } }
///
/// let login = Login {
///     user_id: "user-1".to_owned(),
///     password: "secret".to_owned(),
///     codes: vec!["123456".to_owned()],
///     attempts: 1,
/// };
/// assert_eq!(
///     format!("{login:?}"),
///     r#"Login { user_id: "user-1", password: "[REDACTED]", codes: 1, .. }"#
/// );
/// ```
#[macro_export]
macro_rules! debug_fields {
    ($(|$it:ident|)? $name:ident $(<$lifetime:lifetime>)? { $($shown:tt)+ }) => {
        impl ::std::fmt::Debug for $name $(<$lifetime>)? {
            fn fmt(&self, f: &mut ::std::fmt::Formatter<'_>) -> ::std::fmt::Result {
                $(let $it = self;)?
                $crate::debug_fields!(@show self, f.debug_struct(stringify!($name)), $($shown)+)
            }
        }
    };
    (@show $self:ident, $shown:expr $(,)?) => { $shown.finish() };
    (@show $self:ident, $shown:expr, ..) => { $shown.finish_non_exhaustive() };
    (@show $self:ident, $shown:expr, $field:ident: $text:literal $(, $($rest:tt)*)?) => {
        $crate::debug_fields!(@show $self, $shown.field(stringify!($field), &$text), $($($rest)*)?)
    };
    (@show $self:ident, $shown:expr, $field:ident = $value:expr $(, $($rest:tt)*)?) => {
        $crate::debug_fields!(@show $self, $shown.field(stringify!($field), &$value), $($($rest)*)?)
    };
    (@show $self:ident, $shown:expr, $field:ident $(, $($rest:tt)*)?) => {
        $crate::debug_fields!(
            @show $self, $shown.field(stringify!($field), &$self.$field), $($($rest)*)?
        )
    };
}

#[cfg(test)]
mod tests {
    struct Signer<'a> {
        device_id: &'a str,
        secret_key: &'a [u8],
    }

    crate::debug_fields! { |it| Signer<'_> { device_id, key_bytes = it.secret_key.len() } }

    struct Nothing {
        secret: u8,
    }

    crate::debug_fields! { Nothing { .. } }

    #[test]
    fn only_listed_fields_are_shown() {
        let signer = Signer {
            device_id: "device-1",
            secret_key: &[7; 32],
        };
        assert_eq!(
            format!("{signer:?}"),
            r#"Signer { device_id: "device-1", key_bytes: 32 }"#
        );
        let nothing = Nothing { secret: 7 };
        assert_eq!(nothing.secret, 7);
        assert_eq!(format!("{nothing:?}"), "Nothing { .. }");
    }

    #[test]
    fn the_alternate_form_puts_each_field_on_its_own_line() {
        let signer = Signer {
            device_id: "device-1",
            secret_key: &[],
        };
        assert_eq!(
            format!("{signer:#?}"),
            "Signer {\n    device_id: \"device-1\",\n    key_bytes: 0,\n}"
        );
    }
}
