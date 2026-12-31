//! Zero-cost `#[repr(transparent)]` borrowed identifier and digest newtypes
//! shared across `crate::sync` and `crate::admin` trust boundaries.
//!
//! Each wrapper is layout-identical to `&str` (`size_of::<T>() == size_of::<&str>()`)
//! and carries no `serde::Deserialize` or generic `AsRef<str>` bloat so WASM
//! binary size stays flat while preventing swapped IDs/digests at compile time.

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
    /// Borrowed encrypted attachment blob identifier (`blobId`).
    pub struct BlobId;
}

borrowed_id_newtype! {
    /// Borrowed container identifier (`containerId`).
    pub(crate) struct ContainerId;
}

borrowed_id_newtype! {
    /// Borrowed SHA-256 access manifest hash (`manifestHash`).
    pub(crate) struct ManifestHash;
}

borrowed_id_newtype! {
    /// Borrowed principal identifier (`principalId`, e.g. group or organization ID).
    pub(crate) struct PrincipalId;
}

borrowed_id_newtype! {
    /// Borrowed principal or device state hash (`stateHash`).
    pub(crate) struct StateHash;
}

#[cfg(test)]
mod tests {
    use std::mem::size_of;

    use super::{
        BlobId, ContainerId, DocumentId, ManifestHash, OrganizationId, PrincipalId, StateHash,
    };

    #[test]
    fn borrowed_ids_have_zero_size_overhead() {
        assert_eq!(size_of::<DocumentId<'_>>(), size_of::<&str>());
        assert_eq!(size_of::<OrganizationId<'_>>(), size_of::<&str>());
        assert_eq!(size_of::<BlobId<'_>>(), size_of::<&str>());
        assert_eq!(size_of::<ContainerId<'_>>(), size_of::<&str>());
        assert_eq!(size_of::<ManifestHash<'_>>(), size_of::<&str>());
        assert_eq!(size_of::<PrincipalId<'_>>(), size_of::<&str>());
        assert_eq!(size_of::<StateHash<'_>>(), size_of::<&str>());
        assert_eq!(DocumentId::new("doc-1").as_str(), "doc-1");
        assert_eq!(OrganizationId::new("org-1").as_str(), "org-1");
        assert_eq!(BlobId::new("blob-1").as_str(), "blob-1");
        assert_eq!(ContainerId::new("ctr-1").as_str(), "ctr-1");
        assert_eq!(ManifestHash::new("hash-1").as_str(), "hash-1");
        assert_eq!(PrincipalId::new("prin-1").as_str(), "prin-1");
        assert_eq!(StateHash::new("state-1").as_str(), "state-1");
    }
}
