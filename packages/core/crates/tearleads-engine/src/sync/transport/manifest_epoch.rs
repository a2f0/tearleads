//! The number in `documents.access_epoch`.

use serde_json::Value;
use tearleads_core::canonical::StringMap;

use crate::sync::SyncError;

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
pub(in crate::sync) fn hash_at_epoch(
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
    #![allow(clippy::unwrap_used)]

    use tearleads_client::repos::incidents::list_security_incidents;
    use tearleads_client::repos::restored_checkpoints::{
        RestoredCheckpoint, list_restored_checkpoints, replace_restored_checkpoints,
    };

    use super::*;
    use crate::admin::tests::admin_roster_vouching_fixtures::ORG_ID;
    use crate::sync::deletions::purge_world::{CAROL_, OLD, SUB, TRASH, World};
    use crate::sync::deletions::purge_world_people::hash_of;
    use crate::sync::keys::content_key_signer_fixture::DOC;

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

    /// What a restored file says of a folder or a note.
    fn says(world: &mut World, (kind, id): (&str, &str), position: i64, hash: &str) {
        let in_file = RestoredCheckpoint {
            object_kind: kind.to_owned(),
            object_id: id.to_owned(),
            organization_id: ORG_ID.to_owned(),
            position,
            hash: hash.to_owned(),
        };
        replace_restored_checkpoints(&mut world.db, &[in_file]).unwrap();
    }

    fn assert_found(world: &mut World, codes: &[&str], open: usize, case: &str) {
        let found = list_security_incidents(&mut world.db, 10).unwrap();
        let found: Vec<String> = found.into_iter().map(|it| it.code).collect();
        assert_eq!(found, codes, "{case}");
        let mut left = 0;
        for (kind, id) in [FOLDER, NOTE] {
            left += list_restored_checkpoints(&mut world.db, kind, id)
                .unwrap()
                .len();
        }
        assert_eq!(left, open, "{case}");
    }

    fn head_of_trash(world: &World) -> String {
        let folder = world.folder(TRASH);
        hash_of(folder["path"].as_array().unwrap().last().unwrap())
    }

    const FOLDER: (&str, &str) = ("container", TRASH);
    const NOTE: (&str, &str) = ("document", DOC);

    /// A restored file names an earlier state of a folder than the server has now.
    #[test]
    fn a_folder_that_has_changed_since_the_backup_is_compared_along_its_history() {
        for (case, codes) in [("right", &[][..]), ("wrong", &["equivocation"])] {
            let mut world = World::new();
            let first = head_of_trash(&world);
            world.rekey(TRASH);
            let other = "ab".repeat(32);
            let hash = if case == "right" { &first } else { &other };
            says(&mut world, FOLDER, 1, hash);

            world.read_folder(TRASH).unwrap();
            assert_eq!(world.verified_epoch(TRASH), Some(2), "{case}");
            assert_found(&mut world, codes, 0, case);
        }
    }

    /// Carol has deleted the note in the Trash, which got a new key later. The proof shows
    /// the Trash as it was, and that says nothing about how far the server is.
    #[test]
    fn a_folder_in_a_proof_is_not_behind_a_file() {
        for (case, codes) in [("right", &[][..]), ("ahead", &["rollback"])] {
            let mut world = World::new();
            world.trust(&CAROL_);
            world.sync_note();
            world.move_note(&CAROL_, TRASH);
            world.delete_note(&CAROL_);
            world.rekey(TRASH);
            let newest = head_of_trash(&world);
            let epoch = if case == "right" { 2 } else { 9 };
            says(&mut world, FOLDER, epoch, &newest);

            world.ask_for_proof().unwrap();
            assert_eq!(world.verified_epoch(TRASH), Some(1), "{case}");
            assert_found(&mut world, &[], 1, case);

            world.read_folder(TRASH).unwrap();
            assert_eq!(world.verified_epoch(TRASH), Some(2), "{case}");
            assert_found(&mut world, codes, 0, case);
        }
    }

    /// A deletion shows every state of the note that this device has missed, and nothing comes
    /// after it.
    #[test]
    fn a_file_is_compared_with_the_history_of_a_deleted_note() {
        for (case, epoch, codes) in [
            ("right", 3, &[][..]),
            ("wrong", 3, &["equivocation"]),
            ("ahead", 9, &["rollback"]),
        ] {
            let mut world = World::new();
            world.trust(&CAROL_);
            world.sync_note();
            // The first state of the note was followed by a link and the end of the old one.
            world.move_note(&CAROL_, SUB);
            let third = world.head_of_note();
            world.move_note(&CAROL_, TRASH);
            world.delete_note(&CAROL_);
            let other = "ab".repeat(32);
            let hash = if case == "right" { &third } else { &other };
            says(&mut world, NOTE, epoch, hash);
            world.ask_for_proof().unwrap();
            assert_found(&mut world, codes, 0, case);
        }
    }

    /// A change can start from a folder that was read a while ago.
    #[test]
    fn a_folder_that_was_held_in_memory_is_not_behind_a_file() {
        let mut world = World::new();
        // This device knows the group that all of them are shared with.
        world.read_folder(OLD).unwrap();
        let held = world.folder(TRASH);
        world.rekey(TRASH);
        let newest = head_of_trash(&world);
        says(&mut world, FOLDER, 2, &newest);

        world.accept_held(&held).unwrap();
        assert_eq!(world.verified_epoch(TRASH), Some(1));
        assert_found(&mut world, &[], 1, "held");
        world.read_folder(TRASH).unwrap();
        assert_found(&mut world, &[], 0, "read");
    }
}
