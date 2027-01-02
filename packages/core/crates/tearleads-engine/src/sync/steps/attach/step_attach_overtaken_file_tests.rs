//! A waiting upload goes out only while the note names its file. Another device
//! may have replaced that file, and the local copy may be damaged.

#![allow(clippy::unwrap_used, clippy::indexing_slicing)]

use loro::LoroDoc;
use serde_json::json;
use tearleads_client::ports::HttpResponse;
use tearleads_client::repos::attachments::{
    list_attachment_blob_projections, list_pending_attachments, upsert_pending_attachment,
};
use tearleads_client::repos::history::{
    DocumentHistoryUpdate, HistoryUpdateState, SettledTailOrigin, append_history_updates,
};
use tearleads_core::canonical::StringSet;

use crate::blobs::{BlobError, BlobStorePort};
use crate::crdt::document_shape::{
    DOCUMENT_TEXT_KEY, DocumentAttachment, add_document_attachments, initialize_document_kind,
    list_document_attachments,
};
use crate::crdt::{
    create_document_with_peer_id, encode_base64, export_updates_since, import_updates,
};
use crate::editing::DocumentSessionEdit;
use crate::editing::session_ops::apply_edit_to_doc;
use crate::sync::attachments::AttachmentAccessMaterial;
use crate::sync::proj::projections_citations::HeldProjectionCitations;
use crate::sync::step_http::SyncStepProgress;
use crate::sync::steps::attach::step_attach_stage::PreparedStageStart;
use crate::sync::steps::attach::step_attach_upload::UploadPendingAttachmentsStep;
use crate::test_support::{seed_document_stub, staged_pending_attachment};

use super::{SEC_ENV, World, local_key, sec_deps, sec_json_resp, sha};

// Three lengths: a device writes only the fields of an entry that it changes.
const ORIGINAL: &[u8] = b"the file before both devices replaced it";
const MINE: &[u8] = b"the file of this device";
const THEIRS: &[u8] = b"the longer file of the other device";
const MY_BLOB: &str = "44444444-4444-4444-8444-4444444444c1";
const THEIR_BLOB: &str = "44444444-4444-4444-8444-4444444444c2";

/// One device's replacement of the note's file. `typed` is what the device wrote
/// into the note before, without having seen the other replacement.
struct Replacement {
    writer: u64,
    typed: &'static str,
    name: &'static str,
    bytes: &'static [u8],
}

const fn mine(typed: &'static str) -> Replacement {
    Replacement {
        writer: 3,
        typed,
        name: "a.pdf",
        bytes: MINE,
    }
}

const fn theirs(typed: &'static str) -> Replacement {
    Replacement {
        writer: 2,
        typed,
        name: "a.pdf",
        bytes: THEIRS,
    }
}

fn entry(name: &str, bytes: &[u8]) -> DocumentAttachment {
    DocumentAttachment {
        slot_id: "slot-a".to_owned(),
        name: name.to_owned(),
        mime_type: Some("application/pdf".to_owned()),
        byte_length: bytes.len() as u64,
        content_sha256: sha(bytes),
    }
}

/// The note as every device reads it after the replacements met.
fn merged_note(replacements: &[Replacement]) -> LoroDoc {
    let note = create_document_with_peer_id(1).unwrap();
    initialize_document_kind(&note, "note").unwrap();
    add_document_attachments(&note, &[entry("a.pdf", ORIGINAL)]).unwrap();
    let before = export_updates_since(&note, None).unwrap();
    let updates: Vec<Vec<u8>> = replacements
        .iter()
        .map(|replacement| {
            let mut copy = create_document_with_peer_id(replacement.writer).unwrap();
            import_updates(&copy, &[&before]).unwrap();
            copy.get_text(DOCUMENT_TEXT_KEY)
                .insert(0, replacement.typed)
                .unwrap();
            copy.commit();
            let edit = DocumentSessionEdit::ReplaceAttachment {
                attachment: entry(replacement.name, replacement.bytes),
                settle_deferred_initial_update: false,
            };
            let _ = apply_edit_to_doc(&mut copy, &edit).unwrap();
            export_updates_since(&copy, None).unwrap()
        })
        .collect();
    import_updates(&note, &updates).unwrap();
    note
}

fn named_file(note: &LoroDoc) -> DocumentAttachment {
    list_document_attachments(note)[0].clone()
}

/// This device replaced the file with `MINE`, and read `note` before the upload.
fn waiting_replacement(seed: u8, note: &LoroDoc) -> World {
    let mut world = World::new(seed);
    seed_document_stub(&mut world.db, "note", "loc-a", "doc-a");
    append_history_updates(
        &mut world.db,
        &[DocumentHistoryUpdate {
            id: "settled:loc-a:1".to_owned(),
            app_kind: "note".to_owned(),
            local_id: "loc-a".to_owned(),
            update_data: encode_base64(&export_updates_since(note, None).unwrap()),
            created_at: SEC_ENV.now_iso.to_owned(),
            state: HistoryUpdateState::SettledTail {
                origin: SettledTailOrigin::Remote,
                rekey_count: 0,
            },
        }],
    )
    .unwrap();
    let key = local_key(MINE);
    world.blobs.write_blob(&key, MINE).unwrap();
    world.row("a", MINE, None, &key);
    let _ = world.pending("a", MINE, &key);
    world
}

/// The app was closed in the middle of the upload: the server has a part of it.
fn half_finished(world: &mut World) {
    let key = local_key(MINE);
    let staged = staged_pending_attachment("loc-a", "slot-a", &key, MINE, MY_BLOB, "stg-1");
    upsert_pending_attachment(&mut world.db, &staged).unwrap();
}

fn upload_step(world: &World) -> UploadPendingAttachmentsStep {
    UploadPendingAttachmentsStep::new(
        "loc-a".to_owned(),
        "doc-a".to_owned(),
        world.projection("a"),
        AttachmentAccessMaterial {
            organization_id: "org-1".to_owned(),
            document_manifest_hash: "a".repeat(64),
            authorizing_container_path_refs: json!([]),
            authorizing_container_manifest_hashes: vec!["b".repeat(64)],
            wrap_targets: Vec::new(),
            container_public_keys_by_epoch_id: tearleads_core::canonical::StringMap::new(),
        },
    )
}

/// Runs an upload pass up to its first request for a blob and returns the paths
/// that it asked for. `listing` answers for the files that the server has.
fn upload_pass(world: &mut World, listing: &HttpResponse) -> Vec<String> {
    let mut step = upload_step(world);
    let mut held = HeldProjectionCitations::default();
    let mut deps = sec_deps(
        &mut world.exec,
        &mut world.db,
        Some(&mut world.blobs),
        &mut world.rng,
        &mut held,
    );
    let (mut warmed, mut incoming, mut asked) = (StringSet::new(), None, Vec::new());
    while let SyncStepProgress::NeedHttp(req) =
        step.step(&mut deps, incoming.take(), &mut warmed).unwrap()
    {
        asked.push(req.url.trim_start_matches(SEC_ENV.api_origin).to_owned());
        if is_blob_request(&asked) {
            break;
        }
        incoming = Some(Ok(listing.clone()));
    }
    asked
}

fn is_blob_request(asked: &[String]) -> bool {
    asked.last().is_some_and(|path| path.starts_with("/blobs/"))
}

fn assert_dropped(world: &mut World, asked: &[String]) {
    assert!(!is_blob_request(asked), "the upload went on: {asked:?}");
    let waiting = list_pending_attachments(&mut world.db, "loc-a").unwrap();
    assert!(waiting.is_empty(), "it still waits: {waiting:?}");
    assert!(
        world.blobs.read_blob(&local_key(MINE)).unwrap().is_some(),
        "the only copy of this device's file is gone"
    );
}

#[test]
fn the_note_names_the_file_of_the_device_that_had_seen_more_changes() {
    for (replacements, named) in [
        ([mine("a"), theirs("typed before")], THEIRS),
        ([theirs("typed before"), mine("a")], THEIRS),
        ([mine("typed before"), theirs("a")], MINE),
        // As many changes on both devices: the higher writer number decides.
        ([mine("a"), theirs("a")], MINE),
    ] {
        let note = merged_note(&replacements);
        assert_eq!(named_file(&note).content_sha256, sha(named));
    }
}

#[test]
fn an_upload_is_dropped_once_the_note_names_the_other_file() {
    let note = merged_note(&[mine("a"), theirs("typed before")]);
    let mut world = waiting_replacement(0x51, &note);
    let served = world.served("a", THEIR_BLOB, THEIRS);
    let asked = upload_pass(&mut world, &served[0]);
    assert_dropped(&mut world, &asked);

    // A slot whose own upload was dropped gets the file that the note names.
    let asked = world.download_pass("a", &served);
    assert_eq!(
        asked.last().map(String::as_str),
        Some(format!("/blobs/{THEIR_BLOB}/bytes").as_str()),
        "only asked for {asked:?}"
    );
    let rows = list_attachment_blob_projections(&mut world.db, "loc-a").unwrap();
    assert_eq!(rows[0].content_sha256, sha(THEIRS));
    assert_eq!(
        world
            .blobs
            .read_blob(&rows[0].storage_key)
            .unwrap()
            .as_deref(),
        Some(THEIRS)
    );
    assert!(
        world.blobs.read_blob(&local_key(MINE)).unwrap().is_some(),
        "the download took this device's own file away"
    );
}

#[test]
fn a_half_finished_upload_is_dropped_once_the_note_names_the_other_file() {
    let note = merged_note(&[mine("a"), theirs("typed before")]);
    let mut world = waiting_replacement(0x52, &note);
    half_finished(&mut world);
    let served = world.served("a", THEIR_BLOB, THEIRS);
    let asked = upload_pass(&mut world, &served[0]);
    assert_dropped(&mut world, &asked);
}

#[test]
fn a_damaged_file_is_not_uploaded_under_the_entry_of_the_intact_one() {
    let mut world = waiting_replacement(0x53, &merged_note(&[mine("a")]));
    let key = local_key(MINE);
    world.blobs.write_blob(&key, b"damaged").unwrap();
    let asked = upload_pass(
        &mut world,
        &sec_json_resp(200, &json!({ "attachments": [] })),
    );
    assert_dropped(&mut world, &asked);
}

/// A local store whose files cannot be read at the moment.
struct UnreadableStore;

impl BlobStorePort for UnreadableStore {
    fn read_blob(&mut self, _storage_key: &str) -> Result<Option<Vec<u8>>, BlobError> {
        Err(BlobError::Io("the disk is busy".to_owned()))
    }

    fn write_blob(&mut self, _storage_key: &str, _bytes: &[u8]) -> Result<(), BlobError> {
        Ok(())
    }

    fn delete_blob(&mut self, _storage_key: &str) -> Result<(), BlobError> {
        Ok(())
    }
}

#[test]
fn an_upload_waits_on_if_its_file_cannot_be_read() {
    let mut world = waiting_replacement(0x58, &merged_note(&[mine("a")]));
    let before = list_pending_attachments(&mut world.db, "loc-a").unwrap();
    let mut step = upload_step(&world);
    let mut held = HeldProjectionCitations::default();
    let mut unreadable = UnreadableStore;
    let mut deps = sec_deps(
        &mut world.exec,
        &mut world.db,
        Some(&mut unreadable),
        &mut world.rng,
        &mut held,
    );
    let listing = sec_json_resp(200, &json!({ "attachments": [] }));
    let mut incoming = None;
    let refused = loop {
        match step.step(&mut deps, incoming.take(), &mut StringSet::new()) {
            Ok(SyncStepProgress::NeedHttp(_)) => incoming = Some(Ok(listing.clone())),
            Ok(SyncStepProgress::Done(_)) => panic!("the pass ended without a word"),
            Err(err) => break err.to_string(),
        }
    };
    assert!(refused.contains("the disk is busy"), "{refused}");
    assert_eq!(
        list_pending_attachments(&mut world.db, "loc-a").unwrap(),
        before
    );
    let rows = list_attachment_blob_projections(&mut world.db, "loc-a").unwrap();
    assert_eq!(rows[0].storage_key, local_key(MINE));
}

#[test]
fn an_upload_goes_out_while_the_note_names_its_file() {
    for replacements in [
        vec![mine("a")],
        vec![mine("typed before"), theirs("a")],
        vec![theirs("a"), mine("typed before")],
    ] {
        let mut world = waiting_replacement(0x54, &merged_note(&replacements));
        let asked = upload_pass(
            &mut world,
            &sec_json_resp(200, &json!({ "attachments": [] })),
        );
        assert_eq!(asked, ["/blobs/stages/multipart"]);
        let waiting = list_pending_attachments(&mut world.db, "loc-a").unwrap();
        assert_eq!(waiting[0].content_sha256, sha(MINE));
    }
}

#[test]
fn a_half_finished_upload_goes_on_while_the_note_names_its_file() {
    let note = merged_note(&[mine("typed before"), theirs("a")]);
    let mut world = waiting_replacement(0x55, &note);
    half_finished(&mut world);
    let asked = upload_pass(
        &mut world,
        &sec_json_resp(200, &json!({ "attachments": [] })),
    );
    assert_eq!(
        asked.last().map(String::as_str),
        Some("/blobs/stages/multipart/stg-1")
    );
}

/// The fields of an entry merge one by one, and a device writes only those that
/// it changes. The hash can therefore come from one device and the rest from the
/// other, so only the hash tells whose file the note names.
#[test]
fn an_upload_goes_out_although_the_entry_has_the_name_and_size_of_the_other_file() {
    let renamed = Replacement {
        name: "renamed.pdf",
        ..theirs("a")
    };
    let note = merged_note(&[mine("a"), renamed]);
    let mixed = named_file(&note);
    assert_eq!(mixed.content_sha256, sha(MINE));
    assert_eq!(mixed.name, "renamed.pdf");
    assert_eq!(mixed.byte_length, THEIRS.len() as u64);

    let mut world = waiting_replacement(0x56, &note);
    let asked = upload_pass(
        &mut world,
        &sec_json_resp(200, &json!({ "attachments": [] })),
    );
    assert_eq!(asked, ["/blobs/stages/multipart"]);
}

#[test]
fn dropping_an_upload_keeps_a_newer_one_for_the_same_slot() {
    const NEWEST: &[u8] = b"replaced once more while the pass was running";
    let mut world = World::new(0x57);
    world.note("a", NEWEST);
    world.blobs.write_blob(&local_key(MINE), MINE).unwrap();
    let overtaken = world.pending("a", MINE, &local_key(MINE));
    let newest = world.pending("a", NEWEST, &local_key(NEWEST));
    assert!(matches!(
        world.start_upload("a", overtaken).unwrap(),
        PreparedStageStart::SkipSlot
    ));
    assert_eq!(
        list_pending_attachments(&mut world.db, "loc-a").unwrap(),
        [newest]
    );
}
