//! Moves that the server has not taken over, seen from what they concern.
//!
//! Until a move is settled the server still has the note or folder in its old
//! place, under keys that the members of that place hold. What is sent meanwhile
//! can be read by them, also if it was written after the move.

use crate::ports::{SqlValue, StoragePort};
use tearleads_core::canonical::StringSet;

pub use super::intent_cancel_ops::wake_blocked_cancelled_container_moves_in_tx;
use super::intents::CANCELLED_HOLD_KIND;
use super::{RepoError, exec_sql, req_text};

/// Whether a sync pass may send what this device wrote.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OutgoingWrites {
    /// It may.
    Send,
    /// The caller asked for a read.
    ReadOnly,
    /// A move of the note or folder, or of a folder above it, is not settled.
    HeldByMove,
    /// Somebody could read it who could not where it was written (`typed_places`).
    HeldByPlace,
}

impl OutgoingWrites {
    /// The state that a pass starts in.
    #[must_use]
    pub const fn read_only(read_only: bool) -> Self {
        if read_only {
            Self::ReadOnly
        } else {
            Self::Send
        }
    }

    /// Looks for a move that the document waits for. To be asked right before its
    /// writes are picked up, so that a move made during the pass counts.
    ///
    /// What was picked up is sent even if a move follows before the request. It was
    /// written in the old place, for the members of that place, and nothing that is
    /// written after the move is added to it.
    ///
    /// # Errors
    /// Returns [`RepoError::Storage`].
    pub fn after_document_moves<S: StoragePort + ?Sized>(
        self,
        storage: &mut S,
        local_id: &str,
        document_id: &str,
    ) -> Result<Self, RepoError> {
        if self != Self::Send {
            return Ok(self);
        }
        Ok(Self::unless(document_waits_for_move(
            storage,
            local_id,
            document_id,
        )?))
    }

    /// The same for the name of a folder.
    ///
    /// # Errors
    /// Returns [`RepoError::Storage`].
    pub fn after_container_moves<S: StoragePort + ?Sized>(
        self,
        storage: &mut S,
        container_id: &str,
    ) -> Result<Self, RepoError> {
        if self != Self::Send {
            return Ok(self);
        }
        Ok(Self::unless(container_waits_for_move(
            storage,
            container_id,
        )?))
    }

    /// Whether the pass left writes behind that can go out later.
    #[must_use]
    pub const fn is_held(self) -> bool {
        matches!(self, Self::HeldByMove | Self::HeldByPlace)
    }

    const fn unless(waits: bool) -> Self {
        if waits { Self::HeldByMove } else { Self::Send }
    }
}

/// What waits behind folder moves that the server refused, which end only when
/// the user takes them back. Moves that are still tried are not among them.
#[derive(Debug, Default, PartialEq, Eq)]
pub struct RefusedFolderMoves {
    moved: StringSet,
    below: StringSet,
    documents: StringSet,
}

impl RefusedFolderMoves {
    /// Reads the refused moves and what is below them.
    ///
    /// # Errors
    /// Returns [`RepoError::Storage`].
    pub fn load<S: StoragePort + ?Sized>(storage: &mut S) -> Result<Self, RepoError> {
        Self::behind(storage, REFUSED)
    }

    /// The same for moves that wait until the bill of their organization is paid. They
    /// then go out by themselves, so there is no reason to cancel them.
    ///
    /// # Errors
    /// Returns [`RepoError::Storage`].
    #[cfg(feature = "billing")]
    pub fn load_paused_for_billing<S: StoragePort + ?Sized>(
        storage: &mut S,
    ) -> Result<Self, RepoError> {
        Self::behind(storage, "failure_code = 'billing_paused'")
    }

    /// The same for moves that wait until two-factor authentication is verified
    /// for their organization. They go out once verified, so there is no reason
    /// to cancel them.
    ///
    /// # Errors
    /// Returns [`RepoError::Storage`].
    pub fn load_waiting_for_two_factor<S: StoragePort + ?Sized>(
        storage: &mut S,
    ) -> Result<Self, RepoError> {
        Self::behind(storage, "failure_code = 'two_factor_required'")
    }

    #[inline(never)]
    fn behind<S: StoragePort + ?Sized>(storage: &mut S, which: &str) -> Result<Self, RepoError> {
        let moved = [
            "SELECT subject_id AS id FROM \"local_intents\" \
             WHERE lane = 'container.move' AND sync_status <> 'synced' AND (",
            which,
            ")",
        ]
        .concat();
        let mut found = Self {
            moved: ids(storage, &moved)?,
            ..Self::default()
        };
        if !found.moved.is_empty() {
            let below = [
                "WITH RECURSIVE moved(id) AS (",
                &moved,
                "), below(id) AS (\
                 SELECT c.id FROM \"containers\" c JOIN moved m ON c.parent_id = m.id \
                 UNION \
                 SELECT c.id FROM \"containers\" c JOIN below b ON c.parent_id = b.id)",
            ]
            .concat();
            found.below = ids(storage, &[&below, " SELECT id FROM below"].concat())?;
            found.documents = ids(
                storage,
                &[
                    &below,
                    " SELECT DISTINCT document_id AS id FROM \"document_container_projection\" \
                     WHERE container_id IN (SELECT id FROM moved UNION SELECT id FROM below)",
                ]
                .concat(),
            )?;
        }
        Ok(found)
    }

    /// Whether no folder move is refused.
    #[must_use]
    pub fn is_empty(&self) -> bool {
        self.moved.is_empty()
    }

    /// Whether the document is in such a folder, or below it.
    #[must_use]
    pub fn hold_document(
        &self,
        local_id: &str,
        document_id: Option<&str>,
        container_id: Option<&str>,
    ) -> bool {
        self.documents.contains(local_id)
            || document_id.is_some_and(|id| self.documents.contains(id))
            || container_id.is_some_and(|id| self.hold_new_in(id))
    }

    /// Whether what is put into the folder waits.
    #[must_use]
    pub fn hold_new_in(&self, container_id: &str) -> bool {
        self.moved.contains(container_id) || self.below.contains(container_id)
    }

    /// Whether the folder is below such a folder. A refused folder has a reason
    /// of its own.
    #[must_use]
    pub fn hold_folder_name(&self, container_id: &str) -> bool {
        self.below.contains(container_id)
    }
}

#[cfg(feature = "billing")]
const REFUSED: &str = "(failure_code IS NOT NULL OR sync_status IN ('denied', 'unavailable')) \
    AND COALESCE(failure_code, '') NOT IN ('billing_paused', 'two_factor_required')";
#[cfg(not(feature = "billing"))]
const REFUSED: &str = "(failure_code IS NOT NULL OR sync_status IN ('denied', 'unavailable')) \
    AND COALESCE(failure_code, '') <> 'two_factor_required'";

fn ids<S: StoragePort + ?Sized>(storage: &mut S, sql: &str) -> Result<StringSet, RepoError> {
    let found = exec_sql(storage, sql, Vec::new())?;
    let rows = found.rows.iter();
    rows.map(|row| req_text(row, "local_intents", "id"))
        .collect()
}

const FOLDERS_OF_DOCUMENT: &str = r#"SELECT container_id FROM "document_container_projection"
     WHERE document_id IN (?1, ?2)
   UNION SELECT container_id FROM "document_projection" WHERE local_id = ?2"#;

/// Whether a move of the document, or of a folder above it, is not settled.
///
/// A refused move counts until the user ends it, also while the document is shown in
/// its old place again. What was written for the new place must not reach the members
/// of the old one before the user knows about the refusal.
///
/// # Errors
/// Returns [`RepoError::Storage`].
pub fn document_waits_for_move<S: StoragePort + ?Sized>(
    storage: &mut S,
    local_id: &str,
    document_id: &str,
) -> Result<bool, RepoError> {
    let own = own_placement_sql();
    let ids = [document_id, local_id, ""];
    waits_for_move(storage, FOLDERS_OF_DOCUMENT, &own, ids)
}

/// Whether a move of the folder, or of a folder above it, is not settled.
///
/// # Errors
/// Returns [`RepoError::Storage`].
pub fn container_waits_for_move<S: StoragePort + ?Sized>(
    storage: &mut S,
    container_id: &str,
) -> Result<bool, RepoError> {
    waits_for_move(storage, "SELECT ?2", "0", ["", container_id, ""])
}

/// Whether nothing may be put into the folder yet: its creation is not settled, or a
/// move of it or of a folder above it is not. Until then the members of its old place
/// could read what arrives in it.
///
/// Waiting changes wait only for folders above their own place on this device. Folders
/// that lie in each other could wait for each other for good, so that a move asks
/// [`move_waits_for_target`].
///
/// # Errors
/// Returns [`RepoError::Storage`].
pub fn container_takes_nothing_yet<S: StoragePort + ?Sized>(
    storage: &mut S,
    container_id: &str,
) -> Result<bool, RepoError> {
    move_waits_for_target(storage, "", container_id)
}

/// Whether a move of `container_id` has to wait until `target_id` takes something.
///
/// It waits for no other move if the target lies inside the folder itself, as after somebody
/// else has moved it there. None opens that circle, and until then both folders are hidden.
///
/// # Errors
/// Returns [`RepoError::Storage`].
pub fn move_waits_for_target<S: StoragePort + ?Sized>(
    storage: &mut S,
    container_id: &str,
    target_id: &str,
) -> Result<bool, RepoError> {
    let own = "i.lane = 'container.create' AND i.subject_id = ?1";
    let ids = [target_id, target_id, container_id];
    waits_for_move(storage, "SELECT ?2", own, ids)
}

/// The folder and every one that it lies in on this device.
///
/// # Errors
/// Returns [`RepoError::Storage`].
pub fn folder_and_above<S: StoragePort + ?Sized>(
    storage: &mut S,
    container_id: &str,
) -> Result<StringSet, RepoError> {
    let sql = r#"WITH RECURSIVE above(id) AS (
                   SELECT ?1
                   UNION
                   SELECT c.parent_id FROM "containers" c JOIN above a ON c.id = a.id
                 )
                 SELECT id FROM above WHERE id IS NOT NULL"#;
    let found = exec_sql(storage, sql, vec![SqlValue::Text(container_id.to_owned())])?;
    let rows = found.rows.iter();
    rows.map(|row| req_text(row, "containers", "id")).collect()
}

/// Folders with a move that is not settled, each with one that has to leave it: the server
/// still has that one in it, or below it, and this device does not.
///
/// A folder that leaves inside another one that is moved is not named. It is gone from the
/// outer folder as soon as the other one is. A cancelled move may have gone through, so that
/// its target counts as well.
///
/// # Errors
/// Returns [`RepoError::Storage`].
pub fn folders_with_leavers<S: StoragePort + ?Sized>(
    storage: &mut S,
) -> Result<Vec<(String, String)>, RepoError> {
    let sql = format!(
        r#"WITH RECURSIVE moves AS (
             SELECT subject_id AS id, NULLIF(source_container_id, '') AS source,
                    CASE WHEN hold_kind = '{CANCELLED_HOLD_KIND}'
                         THEN target_container_id END AS cancelled
             FROM "local_intents" WHERE lane = 'container.move' AND sync_status <> 'synced'
           ), here(moved, id) AS (
             SELECT id, id FROM moves
             UNION
             SELECT h.moved, c.parent_id FROM here h JOIN "containers" c ON c.id = h.id
           ), there(moved, id) AS (
             SELECT id, id FROM moves
             UNION
             SELECT t.moved, p.parent FROM there t
             JOIN (
               SELECT c.id, COALESCE(m.source, c.parent_id) AS parent
               FROM "containers" c LEFT JOIN moves m ON m.id = c.id
               UNION ALL
               SELECT id, cancelled FROM moves WHERE cancelled IS NOT NULL
             ) p ON p.id = t.id
             WHERE t.id = t.moved OR t.id NOT IN (SELECT id FROM moves)
                OR NOT EXISTS (SELECT 1 FROM here h WHERE h.moved = t.moved AND h.id = t.id)
           )
           SELECT id, moved FROM there t
           WHERE id <> moved AND id IN (SELECT id FROM moves)
             AND NOT EXISTS (SELECT 1 FROM here h WHERE h.moved = t.moved AND h.id = t.id)"#
    );
    let found = exec_sql(storage, &sql, Vec::new())?;
    let rows = found.rows.iter();
    rows.map(|row| {
        let text = |column| req_text(row, "local_intents", column);
        Ok((text("id")?, text("moved")?))
    })
    .collect()
}

/// An active `document.link` holds nothing, whether it waits or was refused. It only gives
/// the document a further folder; one that also takes it out of a folder is a `document.move`.
/// The document keeps its readers, so nothing is written for others than it has. A cancelled
/// placement still holds writes until a fresh read confirms whether the server accepted it.
fn own_placement_sql() -> String {
    format!(
        "i.lane = 'document.placement' AND i.subject_id = ?1 \
         AND (i.intent_type <> 'document.link' OR i.hold_kind = '{CANCELLED_HOLD_KIND}')"
    )
}

/// `ids` are the subject in `own`, what `folders` starts at, and a folder below which no
/// move counts. `UNION` drops folders that were seen before, so a cycle ends the walk.
///
/// The target of a cancelled move is where the server has the folder. That can lie in a
/// circle while this device still shows the folder elsewhere, so the walk goes both ways.
fn waits_for_move<S: StoragePort + ?Sized>(
    storage: &mut S,
    folders: &str,
    own: &str,
    ids: [&str; 3],
) -> Result<bool, RepoError> {
    let found = exec_sql(
        storage,
        &format!(
            r#"WITH RECURSIVE above(id) AS (
                 {folders}
                 UNION
                 SELECT c.parent_id FROM "containers" c JOIN above a ON c.id = a.id
                 UNION
                 SELECT m.target_container_id FROM "local_intents" m
                 JOIN above a ON m.subject_id = a.id
                 WHERE m.lane = 'container.move' AND m.sync_status <> 'synced'
                   AND m.hold_kind = '{CANCELLED_HOLD_KIND}'
               )
               SELECT 1 AS waits FROM "local_intents" i
               WHERE i.sync_status <> 'synced'
                 AND (({own})
                   OR (i.lane = 'container.move'
                       AND i.subject_id IN (SELECT id FROM above WHERE id IS NOT NULL)
                       AND NOT EXISTS (SELECT 1 FROM above WHERE id = ?3)))
               LIMIT 1"#
        ),
        ids.map(|id| SqlValue::Text(id.to_owned())).to_vec(),
    )?;
    Ok(!found.rows.is_empty())
}
