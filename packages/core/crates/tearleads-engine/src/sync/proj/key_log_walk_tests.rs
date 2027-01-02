//! What the walk over a key log accepts. The keys here are one repeated byte,
//! and the tag of a key is its epoch and that byte.

use zeroize::Zeroizing;

use super::{EpochKey, KeyLogRefusals, LoggedEpoch, LoggedKeys, RecoveredKey, recover_logged_keys};
use crate::sync::SyncError;
use crate::sync::keys::epoch_keys::KeyringEntry;
use crate::sync::proj::projections_logs_parse::KeyLogBridgeWire;

fn tag(epoch: u32, byte: u8) -> String {
    format!("{epoch}:{byte}")
}

/// A log entry. `opens_to` is what a retained wrap of the epoch opens to, and
/// `bridge` is the tag that its bridge names and the key that it opens to, if it opens.
struct Entry {
    epoch: u32,
    tag: Option<String>,
    opens_to: Option<u8>,
    bridge: Option<(KeyLogBridgeWire, Option<u8>)>,
}

fn entry(epoch: u32, byte: u8) -> Entry {
    Entry {
        epoch,
        tag: Some(tag(epoch, byte)),
        opens_to: None,
        bridge: None,
    }
}

fn bridged(epoch: u32, byte: u8, to: u8) -> Entry {
    let wire = KeyLogBridgeWire {
        predecessor_tag: tag(epoch - 1, to),
        iv_b64: String::new(),
        wrapped_key_b64: String::new(),
    };
    Entry {
        bridge: Some((wire, Some(to))),
        ..entry(epoch, byte)
    }
}

/// A log, and the epoch, claimed tag and key of each entry of the current keyring.
#[derive(Default)]
struct Log {
    entries: Vec<Entry>,
    keyring: Vec<(u32, String, u8)>,
}

impl LoggedKeys for Log {
    fn refusals(&self) -> &'static KeyLogRefusals {
        &KeyLogRefusals {
            current_key: "current key",
            current_entry: "current entry",
            missing_tag: "missing tag",
            bridge_tag: "bridge tag",
        }
    }

    fn epochs(&self) -> Vec<LoggedEpoch<'_>> {
        let entries = self.entries.iter();
        entries
            .map(|entry| LoggedEpoch {
                epoch: entry.epoch,
                tag: entry.tag.as_deref(),
                bridge: entry.bridge.as_ref().map(|(wire, _)| wire),
            })
            .collect()
    }

    fn tag_of(&self, epoch: u32, key: &[u8; 32]) -> Result<String, SyncError> {
        Ok(tag(epoch, key[0]))
    }

    fn open_keyring(&self) -> Vec<KeyringEntry> {
        let entries = self.keyring.iter();
        entries
            .map(|(epoch, name, byte)| KeyringEntry {
                epoch: *epoch,
                name: name.clone(),
                key: Zeroizing::new([*byte; 32]),
            })
            .collect()
    }

    fn unwrap_retained(
        &self,
        position: usize,
        epoch: u32,
        _tag: &str,
    ) -> Result<Option<RecoveredKey>, SyncError> {
        let entry = &self.entries[position];
        assert_eq!(entry.epoch, epoch);
        Ok(entry.opens_to.map(|byte| Zeroizing::new([byte; 32])))
    }

    fn open_bridge(
        &self,
        bridge: &KeyLogBridgeWire,
        _successor: &EpochKey<'_>,
    ) -> Result<RecoveredKey, SyncError> {
        let bridges = self
            .entries
            .iter()
            .filter_map(|entry| entry.bridge.as_ref());
        let (_, byte) = bridges
            .into_iter()
            .find(|(wire, _)| wire == bridge)
            .unwrap();
        let byte = byte.ok_or_else(|| SyncError::crypto("bridge does not open"))?;
        Ok(Zeroizing::new([byte; 32]))
    }
}

/// Recovers from `log` with the key `byte` of epoch 3, and the tag of key 3.
fn recover_with(log: &Log, byte: u8) -> Result<Vec<(u32, u8)>, String> {
    let current = EpochKey {
        epoch: 3,
        name: &tag(3, 3),
        key: &[byte; 32],
    };
    recover_logged_keys(log, &current)
        .map(|keys| keys.iter().map(|(epoch, key)| (*epoch, key[0])).collect())
        .map_err(|err| err.to_string())
}

fn recover(log: &Log) -> Result<Vec<(u32, u8)>, String> {
    recover_with(log, 3)
}

fn log(entries: Vec<Entry>) -> Log {
    Log {
        entries,
        ..Log::default()
    }
}

#[test]
fn bridges_and_retained_wraps_lead_back_to_the_first_epoch() {
    let mut entries = vec![entry(1, 1), entry(2, 2), bridged(3, 3, 2)];
    entries[0].opens_to = Some(1);
    assert_eq!(recover(&log(entries)).unwrap(), [(1, 1), (2, 2), (3, 3)]);
}

#[test]
fn a_retained_wrap_helps_when_a_bridge_does_not_open() {
    let mut entries = vec![entry(1, 1), bridged(2, 2, 1), bridged(3, 3, 2)];
    entries[2].bridge.as_mut().unwrap().1 = None;
    assert_eq!(recover(&log(entries)).unwrap(), [(3, 3)]);

    let mut entries = vec![entry(1, 1), bridged(2, 2, 1), bridged(3, 3, 2)];
    entries[2].bridge.as_mut().unwrap().1 = None;
    entries[1].opens_to = Some(2);
    assert_eq!(recover(&log(entries)).unwrap(), [(1, 1), (2, 2), (3, 3)]);
}

#[test]
fn a_current_key_that_is_not_the_logged_one_is_refused() {
    let entries = || vec![entry(3, 3)];
    assert!(
        recover_with(&log(entries()), 9)
            .unwrap_err()
            .contains("current key")
    );
    let other = log(vec![entry(3, 9)]);
    assert!(recover(&other).unwrap_err().contains("current entry 3"));
}

#[test]
fn a_keyring_entry_counts_only_with_the_key_that_it_and_the_log_name() {
    let keyring = vec![
        (1, tag(1, 1), 1),
        // The key is the one that the entry claims, but not the one in the log.
        (2, tag(2, 9), 9),
    ];
    let entries = || vec![entry(1, 1), entry(2, 2), entry(3, 3)];
    let forged = Log {
        entries: entries(),
        keyring,
    };
    assert_eq!(recover(&forged).unwrap(), [(1, 1), (3, 3)]);

    // The log has no entry for this epoch, and the entry claims another key.
    let mislabeled = Log {
        entries: vec![entry(3, 3)],
        keyring: vec![(1, tag(1, 1), 9), (2, tag(2, 2), 2)],
    };
    assert_eq!(recover(&mislabeled).unwrap(), [(2, 2), (3, 3)]);
}

#[test]
fn a_bridge_to_a_key_that_the_log_does_not_name_is_refused() {
    let log = log(vec![entry(2, 2), bridged(3, 3, 9)]);
    assert!(recover(&log).unwrap_err().contains("bridge tag 2"));
}

#[test]
fn an_epoch_without_a_tag_is_refused() {
    let mut entries = vec![entry(1, 1), entry(3, 3)];
    entries[0].tag = None;
    assert!(recover(&log(entries)).unwrap_err().contains("missing tag"));
}

#[test]
fn the_later_of_two_entries_for_an_epoch_counts() {
    let mut later = entry(2, 2);
    later.opens_to = Some(2);
    let log = log(vec![entry(3, 3), entry(2, 9), later]);
    assert_eq!(recover(&log).unwrap(), [(2, 2), (3, 3)]);
}
