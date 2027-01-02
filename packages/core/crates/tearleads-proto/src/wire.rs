//! Maps the enums of a message to Rust enums, with the fields that belong to each variant.
//!
//! A message holds the fields of every variant side by side, and a status or an event
//! kind says which of them count. [`read_variant!`](crate::read_variant) reads such a
//! value and [`write_variant!`](crate::write_variant) writes one back.
//! [`wire_enums!`](crate::wire_enums) is for enums without fields.

/// Why a wire value was refused: it is unspecified, or names no variant.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct UnknownVariant(pub &'static str);

/// A Rust enum whose variants have the same names as those of a wire enum.
pub trait WireEnum: Sized {
    /// Reads a wire value.
    ///
    /// # Errors
    /// Returns [`UnknownVariant`] if `raw` is unspecified or names no variant.
    fn from_wire(raw: i32) -> Result<Self, UnknownVariant>;

    /// The wire value of this variant.
    fn to_wire(self) -> i32;
}

/// Implements [`WireEnum`] for each Rust enum from the list of its variants. An unknown
/// value is refused as `invalid <Rust name>`, or with the text after `else`.
///
/// The list has to name every variant of the wire enum but `Unspecified`, or it does not
/// compile. Those that the Rust enum does not have go last, after a `;`, and are refused.
///
/// ```ignore
/// wire_enums! {
///     PaneRuntimePolicy = proto::PaneRuntimePolicy { Shared, Isolated };
/// }
/// ```
#[macro_export]
macro_rules! wire_enums {
    ($(
        $rust:ident = $ns:ident::$wire:ident {
            $($variant:ident),+ $(,)? $(; $($refused:ident),+ $(,)?)?
        } $(else $refusal:literal)?
    );+ $(;)?) => {
        $(
            impl $crate::WireEnum for $rust {
                fn from_wire(raw: i32) -> Result<Self, $crate::UnknownVariant> {
                    match $ns::$wire::try_from(raw) {
                        $(Ok($ns::$wire::$variant) => Ok(Self::$variant),)+
                        Ok($ns::$wire::Unspecified $($(| $ns::$wire::$refused)+)?) | Err(_) => Err($crate::UnknownVariant(
                            $crate::read_variant!(@refusal $rust $($refusal)?),
                        )),
                    }
                }

                fn to_wire(self) -> i32 {
                    match self {
                        $(Self::$variant => $ns::$wire::$variant.into(),)+
                    }
                }
            }
        )+
    };
}

/// Reads the variant that a wire value names, with its fields. Returns from the calling
/// function if the value is unknown, as `invalid <wire name>` or with the text after `else`.
/// As in [`wire_enums!`](crate::wire_enums), every wire variant has to be named, and those
/// after a `;` are refused. `Unspecified` is refused too, unless the list gives it a value.
///
/// ```ignore
/// let state = read_variant!(req.status, proto::PdfPreviewStatus => PdfPreviewState {
///     Idle,
///     Loading { run: req.current_run, storage_key: req.current_storage_key },
/// });
/// let source = read_variant!(req.source, proto::DocHistorySource {
///     Unspecified => None,
///     Local => Some(DocHistorySource::Local),
///     Signed => Some(DocHistorySource::Signed),
/// });
/// ```
#[macro_export]
macro_rules! read_variant {
    (@refusal $name:ident) => {
        concat!("invalid ", stringify!($name))
    };
    (@refusal $name:ident $refusal:literal) => {
        $refusal
    };
    ($raw:expr, $ns:ident::$wire:ident => $rust:ident {
        $($variant:ident $({ $($field:ident $(: $value:expr)?),+ $(,)? })?),+ $(,)?
        $(; $($refused:ident),+ $(,)?)?
    } $(else $refusal:literal)?) => {
        $crate::read_variant!($raw, $ns::$wire {
            $($variant => $rust::$variant $({ $($field $(: $value)?),+ })?),+
            $(; $($refused),+)?
        } $(else $refusal)?)
    };
    ($raw:expr, $ns:ident::$wire:ident {
        $($variant:ident => $value:expr),+ $(,)?
        $(; $($refused:ident),+ $(,)?)?
    } $(else $refusal:literal)?) => {
        match $ns::$wire::try_from($raw) {
            $(Ok($ns::$wire::$variant) => $value,)+
            #[allow(unreachable_patterns, reason = "the list may give `Unspecified` a value")]
            Ok($ns::$wire::Unspecified $($(| $ns::$wire::$refused)+)?) | Err(_) => {
                return Err($crate::UnknownVariant(
                    $crate::read_variant!(@refusal $wire $($refusal)?),
                )
                .into());
            }
        }
    };
}

/// Writes a variant to the `status` of a reply, and its fields to the fields of the same
/// name. Fields of other variants keep what the reply already holds.
///
/// ```ignore
/// write_variant!(reply, next, PdfPreviewState => proto::PdfPreviewStatus {
///     Idle,
///     Loading { run, storage_key },
/// });
/// ```
///
/// `field: expression` converts a field, and `; ..` after the fields ignores the others.
#[macro_export]
macro_rules! write_variant {
    (@value $field:ident) => {
        $field
    };
    (@value $field:ident $value:expr) => {
        $value
    };
    ($reply:ident, $state:expr, $rust:ident => $ns:ident::$wire:ident {
        $($variant:ident $({ $($field:ident $(: $value:expr)?),+ $(; $rest:tt)? })?),+ $(,)?
    }) => {
        $reply.status = match $state {
            $($rust::$variant $({ $($field),+ $(, $rest)? })? => {
                $($($reply.$field = $crate::write_variant!(@value $field $($value)?);)+)?
                $ns::$wire::$variant
            })+
        }
        .into()
    };
}

/// Implements service methods that only pass their request on, each to the function or
/// closure after `=`.
///
/// ```ignore
/// forward_rpcs! {
///     proto;
///     classify_sync_refusal(ClassifySyncRefusalRequest) -> ClassifySyncRefusalResponse = classify;
/// }
/// ```
#[macro_export]
macro_rules! forward_rpcs {
    ($ns:ident; $($method:ident($request:ident) -> $response:ident = $handler:expr;)+) => {
        $(
            fn $method(&self, request: $ns::$request) -> Result<$ns::$response, Self::Error> {
                ($handler)(request)
            }
        )+
    };
}

/// Builds a message, or another struct, from a value: each field takes the value's field
/// of the same name, or what follows its `:`. Fields after a `;` are converted by the
/// function named there.
///
/// ```ignore
/// message_from!(stats => SeedLocalContinuityResponse {
///     dataset_sha256, contacts_container_id;
///     usize_to_u64(documents_created, folders_created)
/// })
/// ```
#[macro_export]
macro_rules! message_from {
    (@value ($source:expr) $field:ident) => {
        $source.$field
    };
    (@value ($source:expr) $field:ident $value:expr) => {
        $value
    };
    ($source:expr => $message:ident {
        $($field:ident $(: $value:expr)?),+ $(,)?
        $(; $convert:ident($($converted:ident),+ $(,)?))?
    }) => {
        $message {
            $($field: $crate::message_from!(@value ($source) $field $($value)?),)+
            $($($converted: $convert($source.$converted),)+)?
        }
    };
}

#[cfg(test)]
mod tests;
