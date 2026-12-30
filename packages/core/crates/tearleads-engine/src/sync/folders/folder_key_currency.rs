//! Whether anything new may be encrypted for a folder's key.
//!
//! When a folder gets a new key, the folders below it keep theirs until someone
//! writes there. Until then, whoever was removed above still holds the keys
//! below. So a folder's key is current only if every folder on its path hangs on
//! the present key of the folder above it.
//!
//! It also needs the present key of every group that can open it
//! ([`StaleLevels`](crate::sync::mutations::stale_levels::StaleLevels)).

use serde_json::Value;

use crate::sync::SyncError;
use crate::sync::documents::document_stale_heal_support::{
    collect_verified_container_heads, req_field,
};
use crate::sync::mutations::stale_document_folders::StaleDocumentFolders;

pub use self::share::FolderForShare;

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
    /// The key of the last folder on a verified `path`, whose verified key
    /// levels are `keks`.
    ///
    /// # Errors
    /// Returns [`SyncError`] if a field is missing, or if the folder's state and
    /// its key level name different keys.
    pub fn of_path(path: &[Value], keks: &[Value]) -> Result<Self, SyncError> {
        let (Some(folder), Some(level)) = (path.last(), keks.last()) else {
            return Err(SyncError::protocol("folder path is empty"));
        };
        if path.len() != keks.len() {
            return Err(SyncError::protocol(
                "projection containerKeks length must match path",
            ));
        }
        let state = state_of(folder)?;
        if req_field(state, "containerKeyEpochId", "folder state")?
            != req_field(level, "containerKeyEpochId", "folder key level")?
        {
            return Err(SyncError::protocol(
                "folder state containerKeyEpochId disagrees with its key level",
            ));
        }
        let outdated = outdated_levels(keks).next();
        Ok(Self {
            key: req_field(state, "containerKeyPublicKey", "folder state")?.to_owned(),
            currency: outdated.map_or(KeyCurrency::Current, |id| KeyCurrency::Outdated {
                container_id: id.to_owned(),
            }),
        })
    }

    /// The key of the last folder on a verified public path of
    /// `doc_projection`, for which no key levels are served.
    pub(in crate::sync) fn of_public_path(
        path: &[Value],
        doc_projection: &Value,
    ) -> Result<Self, SyncError> {
        let folder = path
            .last()
            .ok_or_else(|| SyncError::protocol("public folder path is empty"))?;
        let mut currency = KeyCurrency::Current;
        for pair in path.windows(2) {
            let [above, below] = pair else { continue };
            if !hangs_on_present_key(state_of(above)?, state_of(below)?, doc_projection)? {
                let container_id = req_field(state_of(below)?, "containerId", "folder state")?;
                currency = KeyCurrency::OutdatedElsewhere {
                    container_id: container_id.to_owned(),
                };
                break;
            }
        }
        Ok(Self {
            key: req_field(state_of(folder)?, "containerKeyPublicKey", "folder state")?.to_owned(),
            currency,
        })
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

/// The folders, from the root down, whose key was made under an older key of
/// the folder above. Accepting a projection has compared
/// `parentContainerKeyEpochId` with what the folder's signed state says.
pub(in crate::sync) fn outdated_levels(keks: &[Value]) -> impl Iterator<Item = &str> {
    keks.windows(2).filter_map(|pair| {
        let [above, below] = pair else { return None };
        let present = above.get("containerKeyEpochId").and_then(Value::as_str);
        let made_under = below
            .get("parentContainerKeyEpochId")
            .and_then(Value::as_str);
        (present.is_none() || made_under != present).then(|| {
            below
                .get("containerId")
                .and_then(Value::as_str)
                .unwrap_or_default()
        })
    })
}

/// Whether the key of `below` was made under the present key of `above`.
fn hangs_on_present_key(
    above: &Value,
    below: &Value,
    doc_projection: &Value,
) -> Result<bool, SyncError> {
    let present = req_field(above, "containerKeyEpochId", "folder state")?;
    let pin = req_field(below, "parentManifestHash", "folder state")?;
    let mut pinned = served_folder_bundles(doc_projection)
        .filter(|bundle| bundle.get("manifestHash").and_then(Value::as_str) == Some(pin))
        .peekable();
    // One of several copies was verified, and nothing says which.
    Ok(pinned.peek().is_some()
        && pinned.all(|bundle| {
            bundle
                .pointer("/state/containerKeyEpochId")
                .and_then(Value::as_str)
                == Some(present)
        }))
}

/// Every copy of a folder's state in a document projection.
fn served_folder_bundles(doc_projection: &Value) -> impl Iterator<Item = &Value> {
    let paths = ["authorizingContainerPaths", "linkedContainerPublicPaths"]
        .into_iter()
        .flat_map(|field| items(doc_projection, field));
    items(doc_projection, "documentContainerManifestHistory").chain(paths.flat_map(|path| {
        items(path, "path").chain(
            items(path, "containerKeks").flat_map(|level| items(level, "containerManifestHistory")),
        )
    }))
}

fn items<'a>(value: &'a Value, field: &str) -> impl Iterator<Item = &'a Value> {
    value
        .get(field)
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
}

fn state_of(bundle: &Value) -> Result<&Value, SyncError> {
    bundle
        .get("state")
        .ok_or_else(|| SyncError::protocol("folder manifest bundle missing state"))
}

/// Refuses to encrypt anything new under the document's present key while the
/// key of a folder it is linked to is outdated, for that opens the present key.
/// `stale` says which folders are, as far as their keys and groups are served.
pub(in crate::sync) fn assert_linked_folder_keys_current(
    doc_projection: &Value,
    stale: StaleDocumentFolders,
) -> Result<(), SyncError> {
    let heads = collect_verified_container_heads(doc_projection)?;
    let linked = doc_projection
        .pointer("/documentManifest/state/linkedContainerIds")
        .and_then(Value::as_array)
        .filter(|ids| !ids.is_empty())
        .ok_or_else(|| SyncError::protocol("documentManifest missing linkedContainerIds"))?;
    for folder in linked.iter().filter_map(Value::as_str) {
        let (.., public_key) = heads.get(folder).ok_or_else(|| {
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
