//! What the handlers share for reading and writing wire enums.

use crate::ViewModelError;

pub(super) fn invalid(msg: &str) -> ViewModelError {
    ViewModelError::InvalidArgument(msg.to_owned())
}

/// A Rust enum whose variants have the same names as those of a wire enum.
pub(super) trait WireEnum: Sized {
    /// Reads a wire value, and refuses an unspecified or unknown one.
    fn from_wire(raw: i32) -> Result<Self, ViewModelError>;
    fn to_wire(self) -> i32;
}

/// Implements [`WireEnum`] for each Rust enum from the list of its variants.
macro_rules! wire_enums {
    ($($rust:ident = $wire:ident { $($variant:ident),+ $(,)? })+) => {
        $(
            impl $crate::handlers::wire::WireEnum for $rust {
                fn from_wire(raw: i32) -> Result<Self, $crate::ViewModelError> {
                    match $wire::try_from(raw) {
                        $(Ok($wire::$variant) => Ok(Self::$variant),)+
                        _ => Err($crate::handlers::wire::invalid(concat!(
                            "invalid ",
                            stringify!($rust)
                        ))),
                    }
                }

                fn to_wire(self) -> i32 {
                    match self {
                        $(Self::$variant => $wire::$variant.into(),)+
                    }
                }
            }
        )+
    };
}

pub(super) use wire_enums;
