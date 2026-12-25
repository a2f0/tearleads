//! The number in `documents.access_epoch`.

use serde_json::Value;
use tearleads_core::canonical::StringMap;

use super::SyncError;

/// Epoch of a document's access manifest, which is the one that a listing
/// names and that decides whether a listing is older than the local row.
///
/// The document's content key has an epoch of its own, which a key renewal
/// raises under an unchanged manifest. This type keeps the two apart: only a
/// manifest yields one, and what stores a verified head asks for one.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct ManifestEpoch(i64);

impl ManifestEpoch {
    /// The epoch of the access manifest in a document's verified projection.
    pub(crate) fn of_projection(projection: &Value) -> Result<Self, SyncError> {
        projection
            .pointer("/documentManifest/state")
            .ok_or_else(|| SyncError::protocol("documentManifest missing state"))
            .and_then(Self::of_state)
    }

    /// The epoch in the `state` of a document's access manifest.
    pub(crate) fn of_state(state: &Value) -> Result<Self, SyncError> {
        state
            .get("epoch")
            .and_then(Value::as_i64)
            .filter(|epoch| *epoch >= 1)
            .map(Self)
            .ok_or_else(|| SyncError::protocol("documentManifest state missing positive epoch"))
    }

    /// The plain number, for a database row.
    pub(crate) const fn get(self) -> i64 {
        self.0
    }
}

/// The manifest hash that an object had at `epoch`, as far as `links` show the history
/// of the state `head_hash`. They name the predecessor and the epoch of each state.
pub(super) fn hash_at_epoch(
    head_hash: &str,
    epoch: i64,
    links: &StringMap<(Option<String>, i64)>,
) -> Option<String> {
    let mut hash = head_hash;
    let mut link = links.get(hash)?;
    while link.1 > epoch {
        hash = link.0.as_deref()?;
        // Each state is later than the one before it, so this ends.
        link = links.get(hash).filter(|before| before.1 < link.1)?;
    }
    (link.1 == epoch).then(|| hash.to_owned())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn links(states: &[(&str, Option<&str>, i64)]) -> StringMap<(Option<String>, i64)> {
        let link = |(hash, before, epoch): &(&str, Option<&str>, i64)| {
            ((*hash).to_owned(), (before.map(str::to_owned), *epoch))
        };
        states.iter().map(link).collect()
    }

    #[test]
    fn a_history_names_the_state_of_each_epoch_that_it_shows() {
        // The state of epoch 1 is not shown, and `other` is of no history of `third`.
        let shown = links(&[
            ("third", Some("second"), 3),
            ("second", Some("first"), 2),
            ("other", None, 1),
        ]);
        for (epoch, state) in [
            (3, Some("third")),
            (2, Some("second")),
            (1, None),
            (4, None),
        ] {
            let found = hash_at_epoch("third", epoch, &shown);
            assert_eq!(found.as_deref(), state, "epoch {epoch}");
        }
        assert_eq!(hash_at_epoch("unknown", 1, &shown), None);
    }

    #[test]
    fn a_history_that_runs_in_a_circle_ends() {
        let shown = links(&[("a", Some("b"), 5), ("b", Some("a"), 5)]);
        assert_eq!(hash_at_epoch("a", 1, &shown), None);
    }
}
