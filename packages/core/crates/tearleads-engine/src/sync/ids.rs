//! Zero-cost `#[repr(transparent)]` borrowed identifier and digest newtypes
//! shared across `crate::sync` and `crate::admin` trust boundaries.
//!
//! Prevents accidental argument swaps (e.g. `OrganizationId` vs `DocumentId`
//! vs `ContainerId` vs `PrincipalId` vs `StateHash`) at compile time with
//! zero WASM code-size or runtime overhead.

macro_rules! borrowed_id_newtype {
    (
        $(#[$meta:meta])*
        $vis:vis struct $name:ident;
    ) => {
        $(#[$meta])*
        #[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
        #[repr(transparent)]
        $vis struct $name<'a>(&'a str);

        impl<'a> $name<'a> {
            /// Wraps a borrowed identifier or digest slice.
            #[must_use]
            $vis const fn new(value: &'a str) -> Self {
                Self(value)
            }

            /// Returns the underlying string slice.
            #[must_use]
            $vis const fn as_str(self) -> &'a str {
                self.0
            }
        }
    };
}

borrowed_id_newtype! {
    /// Borrowed server document identifier (`documentId`).
    pub struct DocumentId;
}

borrowed_id_newtype! {
    /// Borrowed organization identifier (`organizationId`).
    pub struct OrganizationId;
}

borrowed_id_newtype! {
    /// Borrowed principal identifier (`principalId`, e.g. group or organization ID).
    pub(crate) struct PrincipalId;
}

borrowed_id_newtype! {
    /// Borrowed principal or device state hash (`stateHash`).
    pub(crate) struct StateHash;
}
