//! Zero-cost `#[repr(transparent)]` borrowed identifier and cryptographic hash
//! newtypes shared across `tearleads-engine::sync`.
//!
//! Each wrapper is layout-identical to `&str` (`size_of::<T>() == size_of::<&str>()`)
//! and carries no `serde::Deserialize` or generic `AsRef<str>` bloat so WASM
//! binary size stays flat while preventing swapped IDs/hashes across trust
//! boundaries.

macro_rules! define_borrowed_id {
    ($(#[$meta:meta])* $name:ident) => {
        $(#[$meta])*
        #[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
        #[repr(transparent)]
        pub struct $name<'a>(&'a str);

        impl<'a> $name<'a> {
            /// Wraps a borrowed string slice.
            #[must_use]
            pub const fn new(value: &'a str) -> Self {
                Self(value)
            }

            /// Returns the underlying string slice.
            #[must_use]
            pub const fn as_str(self) -> &'a str {
                self.0
            }
        }
    };
}

define_borrowed_id!(
    /// Borrowed server document identifier (`documentId`).
    DocumentId
);

define_borrowed_id!(
    /// Borrowed organization identifier (`organizationId`).
    OrganizationId
);

define_borrowed_id!(
    /// Borrowed container identifier (`containerId`).
    ContainerId
);

define_borrowed_id!(
    /// Borrowed encrypted attachment blob identifier (`blobId`).
    BlobId
);

define_borrowed_id!(
    /// Borrowed SHA-256 access manifest hash (`manifestHash`).
    ManifestHash
);

#[cfg(test)]
mod tests {
    use std::mem::size_of;

    use super::{BlobId, ContainerId, DocumentId, ManifestHash, OrganizationId};

    #[test]
    fn borrowed_ids_have_zero_size_overhead() {
        assert_eq!(size_of::<DocumentId<'_>>(), size_of::<&str>());
        assert_eq!(size_of::<OrganizationId<'_>>(), size_of::<&str>());
        assert_eq!(size_of::<ContainerId<'_>>(), size_of::<&str>());
        assert_eq!(size_of::<BlobId<'_>>(), size_of::<&str>());
        assert_eq!(size_of::<ManifestHash<'_>>(), size_of::<&str>());
        assert_eq!(DocumentId::new("doc-1").as_str(), "doc-1");
        assert_eq!(OrganizationId::new("org-1").as_str(), "org-1");
        assert_eq!(ContainerId::new("ctr-1").as_str(), "ctr-1");
        assert_eq!(BlobId::new("blob-1").as_str(), "blob-1");
        assert_eq!(ManifestHash::new("hash-1").as_str(), "hash-1");
    }
}
