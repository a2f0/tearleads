//! Whether anything new may be encrypted for a folder's key.
//!
//! When a folder gets a new key, the folders below it keep theirs until someone
//! writes there. Until then, whoever was removed above still holds the keys
//! below. So a folder's key is current only if every folder on its path hangs on
//! the present key of the folder above it.
//!
//! It also needs the present key of every group that can open it
//! ([`StaleLevels`](crate::sync::mutations::stale_levels::StaleLevels)).

use crate::sync::SyncError;
use crate::sync::folders::folder_key_parse::{FolderKekLevelRef, LinkedFolderKeysCheck};
use crate::sync::mutations::stale_document_folders::StaleDocumentFolders;

pub use self::share::FolderForShare;
pub use crate::sync::folders::folder_key_parse::FolderShareProjection;

#[cfg(test)]
#[path = "folder_key_currency_tests.rs"]
mod currency_tests;
#[cfg(test)]
#[path = "folder_key_deep_tests.rs"]
mod deep_tests;
#[cfg(test)]
#[path = "folder_key_currency_fixture.rs"]
pub(in crate::sync) mod fixture;
#[cfg(test)]
#[path = "folder_key_foreign_document_tests.rs"]
mod foreign_document_tests;
#[cfg(test)]
#[path = "folder_key_identity_tests.rs"]
mod identity_tests;
#[cfg(test)]
#[path = "folder_key_link_access_tests.rs"]
mod link_access_tests;
#[cfg(test)]
#[path = "folder_key_link_group_tests.rs"]
mod link_group_tests;
#[cfg(test)]
#[path = "folder_key_move_tests.rs"]
mod move_tests;
#[cfg(test)]
#[path = "folder_key_new_device_tests.rs"]
mod new_device_tests;
#[path = "folder_key_new_document.rs"]
pub(in crate::sync) mod new_document;
#[cfg(test)]
#[path = "folder_key_people_fixture.rs"]
mod people_fixture;
#[cfg(test)]
#[path = "folder_key_people_tests.rs"]
mod people_tests;
#[cfg(test)]
#[path = "folder_key_public_path_tests.rs"]
mod public_path_tests;
#[cfg(test)]
#[path = "folder_key_purge_tests.rs"]
mod purge_tests;
#[path = "folder_key_repair.rs"]
mod repair;
#[cfg(test)]
#[path = "folder_key_repair_tests.rs"]
mod repair_tests;
#[cfg(test)]
#[path = "folder_key_server_fixture.rs"]
mod server_fixture;
#[path = "folder_key_share.rs"]
mod share;
#[cfg(test)]
#[path = "folder_key_signer_tests.rs"]
mod signer_tests;

/// A folder's public key, given out only while it is current.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FolderPublicKey {
    key: String,
    currency: KeyCurrency,
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum KeyCurrency {
    Current,
    /// This folder on the path needs a new key first.
    Outdated {
        container_id: String,
    },
    /// The same, on a path that this user cannot open, so others must do it.
    OutdatedElsewhere {
        container_id: String,
    },
}

impl FolderPublicKey {
    /// Builds a [`FolderPublicKey`] for a verified folder path given the leaf's
    /// public key and the first outdated container on its KEK chain, if any.
    #[must_use]
    pub(in crate::sync) fn from_verified_path(
        public_key: &str,
        first_outdated: Option<&str>,
    ) -> Self {
        Self {
            key: public_key.to_owned(),
            currency: first_outdated.map_or(KeyCurrency::Current, |id| KeyCurrency::Outdated {
                container_id: id.to_owned(),
            }),
        }
    }

    /// Builds a [`FolderPublicKey`] for a verified public folder path given the
    /// leaf's public key and the first outdated container on that inaccessible
    /// path, if any.
    #[must_use]
    pub(in crate::sync) fn from_verified_public_path(
        public_key: &str,
        outdated_elsewhere: Option<&str>,
    ) -> Self {
        Self {
            key: public_key.to_owned(),
            currency: outdated_elsewhere.map_or(KeyCurrency::Current, |id| {
                KeyCurrency::OutdatedElsewhere {
                    container_id: id.to_owned(),
                }
            }),
        }
    }

    /// The key, to encrypt something new for it.
    ///
    /// Knows nothing of groups: whoever asks has to know that the folders on the path
    /// have the present key of each group, or let `folder_for_wrapping` renew them.
    ///
    /// # Errors
    /// Returns [`SyncError::ContainerKekRepairRequired`] if a folder on the path
    /// needs a new key first, or [`SyncError::ContainerKekRepairInaccessible`] if
    /// only others can give it one.
    pub fn for_wrapping(&self) -> Result<&str, SyncError> {
        match &self.currency {
            KeyCurrency::Current => Ok(&self.key),
            KeyCurrency::Outdated { container_id } => Err(SyncError::ContainerKekRepairRequired {
                container_id: container_id.clone(),
            }),
            KeyCurrency::OutdatedElsewhere { container_id } => {
                Err(SyncError::ContainerKekRepairInaccessible {
                    container_id: container_id.clone(),
                })
            }
        }
    }
}

/// Checks whether adjacent KEK levels `(above, below)` show that `below` was
/// wrapped under an older key of `above`, returning `below`'s container ID when so.
#[must_use]
pub(in crate::sync) fn outdated_child_level<'a>(
    above: FolderKekLevelRef<'a>,
    below: FolderKekLevelRef<'a>,
) -> Option<&'a str> {
    let present = above.key_epoch_id;
    let made_under = below.parent_key_epoch_id;
    (present.is_none() || made_under != present).then(|| below.container.unwrap_or_default())
}

/// Refuses to encrypt anything new under the document's present key while the
/// key of a folder it is linked to is outdated, for that opens the present key.
/// `stale` says which folders are, as far as their keys and groups are served.
pub(in crate::sync) fn assert_linked_folder_keys_current(
    check: &LinkedFolderKeysCheck,
    stale: StaleDocumentFolders,
) -> Result<(), SyncError> {
    for folder in &check.linked_container_ids {
        let (.., public_key) = check.heads.get(folder.as_str()).ok_or_else(|| {
            SyncError::Protocol(format!(
                "missing verified container head for linked {folder}"
            ))
        })?;
        let _ = public_key.for_wrapping()?;
    }
    match stale.first_outdated {
        Some(container_id) => Err(SyncError::ContainerKekRepairRequired { container_id }),
        None => Ok(()),
    }
}
