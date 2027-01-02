//! The walk over a key log that recovers the keys of earlier epochs. A folder's
//! KEK log and a document's DEK log are read in the same way; [`LoggedKeys`]
//! says what differs.

use tearleads_core::canonical::sort_stable_by_key;
use zeroize::Zeroizing;

use crate::sync::SyncError;
use crate::sync::proj::projections_logs_parse::KeyLogBridgeWire;
use crate::sync::trust::device_keys::EpochSecretMap;

/// The key of one epoch.
pub(super) type EpochKey = Zeroizing<[u8; 32]>;

/// One epoch of a key log. Its tag names the key that belongs to it: the
/// `containerKeyEpochId` of a KEK, or the `contentKeyCommitment` of a DEK.
#[derive(Clone, Copy)]
pub(super) struct LoggedEpoch<'a> {
    pub(super) epoch: u32,
    pub(super) tag: Option<&'a str>,
    pub(super) bridge: Option<&'a KeyLogBridgeWire>,
}

/// An epoch, its tag and its key.
pub(super) struct TaggedKey<'a> {
    pub(super) epoch: u32,
    pub(super) tag: &'a str,
    pub(super) key: &'a [u8; 32],
}

/// An entry of a sealed keyring, with the tag that the entry claims.
pub(super) struct KeyringKey {
    pub(super) epoch: u32,
    pub(super) tag: String,
    pub(super) key: EpochKey,
}

/// What the refusals of one kind of log say.
pub(super) struct KeyLogRefusals {
    pub(super) current_key: &'static str,
    pub(super) current_entry: &'static str,
    pub(super) missing_tag: &'static str,
    pub(super) bridge_tag: &'static str,
}

/// A key log, and the ways to get at the keys in it.
pub(super) trait LoggedKeys {
    /// What to say when the log contradicts itself or the current key.
    fn refusals(&self) -> &'static KeyLogRefusals;

    /// The epochs in the order of the log.
    fn epochs(&self) -> Vec<LoggedEpoch<'_>>;

    /// The tag that belongs to `key` in `epoch`.
    fn tag_of(&self, epoch: u32, key: &[u8; 32]) -> Result<String, SyncError>;

    /// The entries of the current keyring. There are none if it is absent or does not open.
    fn open_keyring(&self) -> Vec<KeyringKey>;

    /// The key of the log entry at `position`, from a wrap that this device can
    /// open. The key has to match `tag`.
    fn unwrap_retained(
        &self,
        position: usize,
        epoch: u32,
        tag: &str,
    ) -> Result<Option<EpochKey>, SyncError>;

    /// Opens the bridge from `successor` to the key of the epoch before it.
    fn open_bridge(
        &self,
        bridge: &KeyLogBridgeWire,
        successor: &TaggedKey<'_>,
    ) -> Result<EpochKey, SyncError>;
}

/// Recovers the keys of earlier epochs from (1) the current sealed keyring,
/// (2) the retained wraps of each epoch, and (3) the predecessor bridges,
/// newest epoch first. Each key has to match the tag of its epoch.
///
/// # Errors
/// Returns [`SyncError`] if the current key or a bridge contradicts the log,
/// or if an epoch has no tag.
pub(super) fn recover_logged_keys(
    log: &dyn LoggedKeys,
    current: &TaggedKey<'_>,
) -> Result<EpochSecretMap, SyncError> {
    let refusals = log.refusals();
    if log.tag_of(current.epoch, current.key)? != current.tag {
        return Err(SyncError::crypto(refusals.current_key));
    }
    let mut keys = EpochSecretMap::default();
    let _ = keys.insert(current.epoch, Zeroizing::new(*current.key));

    let epochs = sorted_epochs(log.epochs());
    assert_logged_tag(&epochs, current.epoch, current.tag, refusals.current_entry)?;

    for entry in log.open_keyring() {
        let tag = log.tag_of(entry.epoch, &entry.key)?;
        let matches_log =
            find_epoch(&epochs, entry.epoch).is_none_or(|logged| logged.tag == Some(tag.as_str()));
        if tag == entry.tag && matches_log && !keys.contains_key(&entry.epoch) {
            let _ = keys.insert(entry.epoch, entry.key);
        }
    }

    for &(position, LoggedEpoch { epoch, tag, bridge }) in epochs.iter().rev() {
        let tag = tag.ok_or_else(|| SyncError::protocol(refusals.missing_tag))?;
        if !keys.contains_key(&epoch)
            && let Some(key) = log.unwrap_retained(position, epoch, tag)?
        {
            let _ = keys.insert(epoch, key);
        }
        if let Some(key) = keys.get(&epoch).cloned()
            && let Some(bridge) = bridge
            && epoch > 1
            && !keys.contains_key(&(epoch - 1))
        {
            let claimed = &bridge.predecessor_tag;
            assert_logged_tag(&epochs, epoch - 1, claimed, refusals.bridge_tag)?;
            let successor = TaggedKey {
                epoch,
                tag,
                key: &key,
            };
            if let Ok(predecessor) = log.open_bridge(bridge, &successor) {
                let _ = keys.insert(epoch - 1, predecessor);
            }
        }
    }
    Ok(keys)
}

/// An epoch, and its position in the log as it was served.
type PlacedEpoch<'a> = (usize, LoggedEpoch<'a>);

/// Sorts a log by epoch. If an epoch is listed twice, the later entry counts.
fn sorted_epochs(log: Vec<LoggedEpoch<'_>>) -> Vec<PlacedEpoch<'_>> {
    let mut sorted: Vec<PlacedEpoch<'_>> = Vec::with_capacity(log.len());
    for placed in log.into_iter().enumerate() {
        match sorted
            .iter_mut()
            .find(|(_, seen)| seen.epoch == placed.1.epoch)
        {
            Some(seen) => *seen = placed,
            None => sorted.push(placed),
        }
    }
    sort_stable_by_key(&mut sorted, |(_, logged)| logged.epoch);
    sorted
}

fn find_epoch<'a>(epochs: &[PlacedEpoch<'a>], epoch: u32) -> Option<LoggedEpoch<'a>> {
    epochs
        .iter()
        .map(|&(_, logged)| logged)
        .find(|logged| logged.epoch == epoch)
}

/// Refuses `expected` if the log names another key for `epoch`.
fn assert_logged_tag(
    epochs: &[PlacedEpoch<'_>],
    epoch: u32,
    expected: &str,
    refusal: &str,
) -> Result<(), SyncError> {
    match find_epoch(epochs, epoch) {
        Some(logged) if logged.tag != Some(expected) => {
            Err(SyncError::Crypto(format!("{refusal} {epoch}")))
        }
        _ => Ok(()),
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::indexing_slicing)]
#[path = "key_log_walk_tests.rs"]
mod tests;
