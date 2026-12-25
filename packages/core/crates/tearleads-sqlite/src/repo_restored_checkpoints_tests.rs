//! What a restored file says about the server, once the server shows something else.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use tearleads_client::repos::RepoError;
use tearleads_client::repos::checkpoints::{
    AccessManifestCheckpoint, PrincipalPolicyPin, advance_access_manifest_checkpoint,
    advance_access_manifest_checkpoint_along, advance_principal_policy_checkpoint_along,
    get_access_manifest_checkpoint, get_principal_policy_checkpoint,
};
use tearleads_client::repos::incidents::{SecurityIncidentRecord, list_security_incidents};
use tearleads_client::repos::restored_checkpoints::{
    RESTORED_CHECKPOINT_CONTRADICTED, RestoredCheckpoint, VerifiedState, list_restored_checkpoints,
    replace_restored_checkpoints,
};

use crate::NativeSqliteConnection;
use crate::repo_containers_tests::open_migrated_db;

const NOW: &str = "2026-12-25T12:00:00.000Z";

fn hash(of: &str) -> String {
    of.repeat(64)
}

fn restored(kind: &str, position: i64, of: &str) -> RestoredCheckpoint {
    RestoredCheckpoint {
        object_kind: kind.to_owned(),
        object_id: "object".to_owned(),
        organization_id: "org".to_owned(),
        position,
        hash: hash(of),
    }
}

/// A folder of `organization` whose state at `epoch` this device has verified.
fn folder(organization: &str, epoch: i64, of: &str) -> AccessManifestCheckpoint {
    AccessManifestCheckpoint {
        object_kind: "container".to_owned(),
        organization_id: organization.to_owned(),
        object_id: "object".to_owned(),
        epoch,
        manifest_hash: hash(of),
        updated_at: NOW.to_owned(),
    }
}

fn after_a_restore(file: &[RestoredCheckpoint]) -> NativeSqliteConnection {
    let mut conn = open_migrated_db();
    replace_restored_checkpoints(&mut conn, file).unwrap();
    conn
}

/// The server gives `state` as its newest one.
fn serve(
    conn: &mut NativeSqliteConnection,
    state: &AccessManifestCheckpoint,
) -> Result<AccessManifestCheckpoint, RepoError> {
    advance_access_manifest_checkpoint_along(conn, state, true, &|_| None)
}

/// A state of the group.
fn group_state(version: i64, hash: &str, is_newest: bool) -> VerifiedState<'_> {
    VerifiedState {
        object_kind: "group",
        object_id: "object",
        organization_id: "org",
        position: version,
        hash,
        is_newest,
        now_iso: NOW,
    }
}

fn incidents(conn: &mut NativeSqliteConnection) -> Vec<SecurityIncidentRecord> {
    list_security_incidents(conn, 100).unwrap()
}

fn is_open(conn: &mut NativeSqliteConnection, kind: &str) -> bool {
    !list_restored_checkpoints(conn, kind, "object")
        .unwrap()
        .is_empty()
}

#[test]
fn a_state_that_contradicts_a_file_is_accepted_and_recorded_once() {
    for (served, code) in [
        (folder("org", 2, "b"), "rollback"),
        (folder("org", 9, "b"), "equivocation"),
        (folder("other", 9, "a"), "object_mismatch"),
        (folder("other", 12, "b"), "object_mismatch"),
    ] {
        let mut conn = after_a_restore(&[restored("container", 9, "a")]);
        for _ in 0..2 {
            let kept = serve(&mut conn, &served).unwrap();
            assert_eq!(kept, served);
        }
        let found = incidents(&mut conn);
        assert_eq!(found.len(), 1, "{code}: {found:?}");
        assert_eq!(found[0].code, code);
        assert_eq!(found[0].operation, RESTORED_CHECKPOINT_CONTRADICTED);
        assert_eq!(found[0].object_id.as_deref(), Some("object"));
        assert_eq!(found[0].occurrence_count, 1, "{code}");
        let evidence = &found[0].evidence_hashes_json;
        assert!(evidence.contains(&format!("\"restoredFileHash\":\"{}\"", hash("a"))));
        assert!(evidence.contains(&format!("\"servedHash\":\"{}\"", served.manifest_hash)));
        assert!(!is_open(&mut conn, "container"), "{code}");
    }
}

#[test]
fn an_organization_mismatch_records_the_served_head_not_its_history() {
    let mut conn = after_a_restore(&[restored("document", 9, "a")]);
    let served = AccessManifestCheckpoint {
        object_kind: "document".to_owned(),
        organization_id: "other".to_owned(),
        object_id: "object".to_owned(),
        epoch: 12,
        manifest_hash: hash("d"),
        updated_at: NOW.to_owned(),
    };
    let history = |epoch| (epoch == 9).then(|| hash("c"));
    let kept =
        advance_access_manifest_checkpoint_along(&mut conn, &served, true, &history).unwrap();
    assert_eq!(kept, served);
    let found = incidents(&mut conn);
    assert_eq!(found.len(), 1, "{found:?}");
    assert_eq!(found[0].code, "object_mismatch");
    let evidence = &found[0].evidence_hashes_json;
    assert!(evidence.contains(&format!("\"restoredFileHash\":\"{}\"", hash("a"))));
    assert!(
        evidence.contains(&format!("\"servedHash\":\"{}\"", hash("d"))),
        "{evidence}"
    );
    assert!(!is_open(&mut conn, "document"));
}

#[test]
fn a_state_that_confirms_a_file_leaves_no_incident() {
    let mut conn = after_a_restore(&[restored("container", 9, "a")]);
    let _ = serve(&mut conn, &folder("org", 9, "a")).unwrap();
    assert_eq!(incidents(&mut conn), []);
    assert!(!is_open(&mut conn, "container"));
}

#[test]
fn a_later_state_is_compared_along_its_history() {
    for (at_nine, code) in [(Some("a"), None), (Some("b"), Some("equivocation"))] {
        let mut conn = after_a_restore(&[restored("container", 9, "a")]);
        // Without the history nothing is known about epoch 9.
        let _ = serve(&mut conn, &folder("org", 11, "c")).unwrap();
        assert_eq!(incidents(&mut conn), []);
        assert!(is_open(&mut conn, "container"));

        let shown = |epoch| at_nine.filter(|_| epoch == 9).map(hash);
        let later = folder("org", 12, "d");
        let _ = advance_access_manifest_checkpoint_along(&mut conn, &later, true, &shown).unwrap();
        let found: Vec<_> = incidents(&mut conn).into_iter().map(|it| it.code).collect();
        assert_eq!(found.iter().map(String::as_str).next(), code);
        assert!(!is_open(&mut conn, "container"));
    }
}

#[test]
fn the_devices_own_checkpoint_still_refuses_an_older_state() {
    let mut conn = open_migrated_db();
    let own = folder("org", 5, "e");
    let _ = advance_access_manifest_checkpoint(&mut conn, &own).unwrap();
    replace_restored_checkpoints(&mut conn, &[restored("container", 9, "a")]).unwrap();

    let older = serve(&mut conn, &folder("org", 4, "d"));
    assert!(matches!(older, Err(RepoError::RollbackDetected { .. })));
    let other = serve(&mut conn, &folder("org", 5, "d"));
    assert!(matches!(other, Err(RepoError::EquivocationDetected { .. })));
    // The caller records a refusal. This is about the file, which nothing has settled.
    assert_eq!(incidents(&mut conn), []);
    assert!(is_open(&mut conn, "container"));

    // The state it already knew is enough to show that the file is ahead of the server.
    let _ = serve(&mut conn, &own).unwrap();
    assert_eq!(incidents(&mut conn)[0].code, "rollback");
    let kept = get_access_manifest_checkpoint(&mut conn, "container", "org", "object").unwrap();
    assert_eq!(kept, Some(own));
}

#[test]
fn a_groups_policy_is_compared_in_the_same_way() {
    let mut conn = after_a_restore(&[restored("group", 9, "a")]);
    for _ in 0..2 {
        let served = hash("b");
        let served = group_state(1, &served, true);
        let _ = advance_principal_policy_checkpoint_along(&mut conn, &served, &|_| None).unwrap();
    }
    let found = incidents(&mut conn);
    assert_eq!(found.len(), 1, "{found:?}");
    assert_eq!(found[0].code, "rollback");
    assert_eq!(found[0].object_kind, "principal");
    assert_eq!(found[0].operation, RESTORED_CHECKPOINT_CONTRADICTED);
    let known = get_principal_policy_checkpoint(&mut conn, "group", "object").unwrap();
    assert!(matches!(
        known.unwrap().pin,
        PrincipalPolicyPin::Pinned { version: 1, .. }
    ));
}

/// Only the newest state of the server can be behind a file. Another one, such as one that
/// was asked for by its hash, can still have another hash than the file at the same place.
#[test]
fn a_state_that_is_not_the_newest_is_never_behind_a_file() {
    for (position, expected) in [(1, None), (9, Some("equivocation"))] {
        for kind in ["group", "container"] {
            let mut conn = after_a_restore(&[restored(kind, 9, "a")]);
            if kind == "group" {
                let other = hash("b");
                let named = group_state(position, &other, false);
                let _ = advance_principal_policy_checkpoint_along(&mut conn, &named, &|_| None);
            } else {
                let state = folder("org", position, "b");
                let _ = advance_access_manifest_checkpoint(&mut conn, &state).unwrap();
            }
            let found = incidents(&mut conn);
            let found = found.first().map(|it| it.code.as_str());
            assert_eq!(found, expected, "{kind}");
            assert_eq!(is_open(&mut conn, kind), expected.is_none(), "{kind}");
        }
    }
}

#[test]
fn the_next_file_replaces_what_the_last_one_said() {
    let mut conn = after_a_restore(&[restored("container", 9, "a"), restored("group", 9, "a")]);
    replace_restored_checkpoints(&mut conn, &[restored("container", 3, "b")]).unwrap();
    let left = list_restored_checkpoints(&mut conn, "container", "object").unwrap();
    assert_eq!(left, [restored("container", 3, "b")]);
    assert!(!is_open(&mut conn, "group"));
}
