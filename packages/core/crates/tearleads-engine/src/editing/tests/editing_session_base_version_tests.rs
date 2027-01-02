use super::session_fixture::{EditingDevice, TestResult, set_text};
use crate::editing::{
    ApplySessionEditRequest, DocumentSessionCommitMode, DocumentSessionEdit,
    DocumentSessionManager, EditingError, OpenDocumentSessionOptions, SessionEditOutcome,
};

const NOTE: &str = "note";
const NOW: &str = "2026-04-01T00:00:00Z";

fn request<'a>(
    edit: &'a DocumentSessionEdit,
    base_version: Option<&'a str>,
) -> ApplySessionEditRequest<'a> {
    ApplySessionEditRequest {
        local_id: NOTE,
        edit,
        attachment_projections: &[],
        commit_mode: DocumentSessionCommitMode::Immediate,
        base_version,
        now_iso: NOW,
        now_ms: None,
    }
}

/// The second manager stands for whatever else writes the document to disk: a
/// pull, or another command.
#[test]
fn a_text_made_for_an_older_version_does_not_remove_what_arrived_since() -> TestResult {
    let mut dev = EditingDevice::new("editing-base-version", 29, &[])?;
    let (mut page, mut other) = (DocumentSessionManager::new(), DocumentSessionManager::new());
    let mut opts = OpenDocumentSessionOptions::new(NOTE, 111, NOW);
    opts.create_if_missing = true;
    opts.initial_text = Some("Milk.".to_owned());
    let seen = page.open_session(&mut dev.conn, &mut dev.rng, &opts)?;
    opts.peer_id = 222;
    let _ = other.open_session(&mut dev.conn, &mut dev.rng, &opts)?;
    let arrived = set_text("Monday. Milk.");
    let _ = other.apply_edit_request(&mut dev.conn, &mut dev.rng, &request(&arrived, None))?;

    let typed = set_text("Milk. Bread.");
    let made_for = request(&typed, Some(&seen.version_vector));
    let answer = page.apply_edit_request(&mut dev.conn, &mut dev.rng, &made_for)?;
    let SessionEditOutcome::Overtaken(now) = answer else {
        return Err("the edit was carried out".into());
    };
    assert_eq!(now.text, "Monday. Milk.");
    assert_eq!(now.queued_update_id, None);

    let merged = set_text("Monday. Milk. Bread.");
    let made_for = request(&merged, Some(&now.version_vector));
    let answer = page.apply_edit_request(&mut dev.conn, &mut dev.rng, &made_for)?;
    assert!(matches!(answer, SessionEditOutcome::Applied(_)));
    assert_eq!(answer.into_snapshot().text, "Monday. Milk. Bread.");

    // A version that cannot be read is no version that was seen.
    let unreadable = request(&typed, Some("?"));
    let refused = page.apply_edit_request(&mut dev.conn, &mut dev.rng, &unreadable);
    assert!(matches!(refused, Err(EditingError::Crdt(_))), "{refused:?}");
    Ok(())
}
