//! Closed sets of names, each with the one spelling it has in an artifact, a
//! request or the database.

/// Declares a public enum of names, with the text of each. It gets `as_str`,
/// `parse` and `ALL`, so the two directions cannot disagree.
///
/// ```
/// tearleads_core::closed_names! {
/// /// Who may open a folder.
/// Access {
///     /// Only reads.
///     Read => "read",
///     /// Reads and changes.
///     Write => "write",
/// } }
///
/// assert_eq!(Access::Write.as_str(), "write");
/// assert_eq!(Access::parse("read"), Some(Access::Read));
/// assert_eq!(Access::parse("Read"), None);
/// assert_eq!(Access::ALL, [Access::Read, Access::Write]);
/// ```
///
/// A name that only some builds have takes a `#[cfg(…)]` after its comment.
#[macro_export]
macro_rules! closed_names {
    ($(#[$meta:meta])* $name:ident {
        $(
            $(#[doc = $doc:expr])*
            $(#[cfg($($condition:tt)+)])?
            $variant:ident => $text:literal,
        )+
    }) => {
        $(#[$meta])*
        #[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
        pub enum $name {
            $(
                $(#[doc = $doc])*
                #[doc = concat!("`", $text, "`")]
                $(#[cfg($($condition)+)])?
                $variant,
            )+
        }

        impl $name {
            /// Every name, in declaration order.
            pub const ALL: &'static [Self] = &[
                $($(#[cfg($($condition)+)])? Self::$variant,)+
            ];

            /// The name as it is spelled.
            #[must_use]
            pub const fn as_str(self) -> &'static str {
                match self {
                    $($(#[cfg($($condition)+)])? Self::$variant => $text,)+
                }
            }

            /// The name `text` spells, if it is one.
            #[must_use]
            pub fn parse(text: &str) -> Option<Self> {
                match text {
                    $($(#[cfg($($condition)+)])? $text => Some(Self::$variant),)+
                    _ => None,
                }
            }
        }
    };
}
