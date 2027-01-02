//! A device with its database and the documents that are open on it.

use tearleads_client::repos::containers::{ContainerRecord, upsert_container};
use tearleads_client::repos::documents::{DocumentRecord, get_document};
use tearleads_client::repos::history::{
    DocumentHistoryCheckpoint, DocumentHistoryUpdate, SettledTailOrigin,
    list_queued_history_updates,
};
use tearleads_sqlite::NativeSqliteConnection;

use crate::crdt::document_shape::DocumentAttachment;
use crate::crdt::encode_base64;
use crate::editing::{
    DOCUMENTS_APP_KIND, DocumentSessionCommitMode, DocumentSessionEdit, DocumentSessionManager,
    DocumentSessionSnapshot, EditingError, OpenDocumentSessionOptions, TextSpliceEncoding,
};
use crate::test_support::{
    TempTestDir, TestRng, local_folder, open_chacha_db, settled_note_update,
};

pub(super) type TestResult<T = ()> = Result<T, Box<dyn std::error::Error>>;

pub(super) const CREATED_AT: &str = "2026-04-01T00:00:00Z";

pub(super) struct EditingDevice {
    pub(super) conn: NativeSqliteConnection,
    pub(super) rng: TestRng,
    pub(super) mgr: DocumentSessionManager,
    _dir: TempTestDir,
}

impl EditingDevice {
    /// A device that has `folders` and no documents.
    pub(super) fn new(name: &str, seed: u8, folders: &[&str]) -> TestResult<Self> {
        let dir = TempTestDir::new(name);
        let mut conn = open_chacha_db(&dir, "editing.db", seed);
        for id in folders {
            upsert_container(&mut conn, &local_folder(id))?;
        }
        Ok(Self {
            conn,
            rng: TestRng(seed),
            mgr: DocumentSessionManager::new(),
            _dir: dir,
        })
    }

    /// Adds a folder that the user may use with `access`.
    pub(super) fn add_folder(&mut self, id: &str, name: &str, access: &str) -> TestResult {
        upsert_container(
            &mut self.conn,
            &ContainerRecord {
                display_name: Some(name.to_owned()),
                effective_access_level: access.to_owned(),
                ..local_folder(id)
            },
        )?;
        Ok(())
    }

    pub(super) fn open(
        &mut self,
        options: &OpenDocumentSessionOptions,
    ) -> Result<DocumentSessionSnapshot, EditingError> {
        self.mgr
            .open_session(&mut self.conn, &mut self.rng, options)
    }

    /// Carries out `edit`, and queues it for the server.
    pub(super) fn save(
        &mut self,
        local_id: &str,
        edit: &DocumentSessionEdit,
        at: &str,
    ) -> Result<DocumentSessionSnapshot, EditingError> {
        self.edit(local_id, edit, DocumentSessionCommitMode::Immediate, at)
    }

    /// Carries out `edit` in the open document, and stores nothing.
    pub(super) fn stage(
        &mut self,
        local_id: &str,
        edit: &DocumentSessionEdit,
        at: &str,
    ) -> Result<DocumentSessionSnapshot, EditingError> {
        self.edit(local_id, edit, DocumentSessionCommitMode::StageOnly, at)
    }

    pub(super) fn edit(
        &mut self,
        local_id: &str,
        edit: &DocumentSessionEdit,
        mode: DocumentSessionCommitMode,
        at: &str,
    ) -> Result<DocumentSessionSnapshot, EditingError> {
        self.mgr
            .apply_edit(&mut self.conn, &mut self.rng, local_id, edit, mode, at)
    }

    /// The updates of the document that wait for the server.
    pub(super) fn queued(&mut self, local_id: &str) -> TestResult<Vec<DocumentHistoryUpdate>> {
        let queued = list_queued_history_updates(&mut self.conn, DOCUMENTS_APP_KIND, local_id)?;
        Ok(queued)
    }

    /// The stored row of the document.
    pub(super) fn record(&mut self, local_id: &str) -> TestResult<DocumentRecord> {
        let record = get_document(&mut self.conn, DOCUMENTS_APP_KIND, local_id)?;
        Ok(record.ok_or_else(|| format!("{local_id} is not stored"))?)
    }
}

/// A new note with `text` in `folder`.
pub(super) fn note_in(
    folder: &str,
    local_id: &str,
    peer_id: u64,
    text: &str,
) -> OpenDocumentSessionOptions {
    let mut options = OpenDocumentSessionOptions::new(local_id, peer_id, CREATED_AT);
    options.container_id = Some(folder.to_owned());
    options.initial_text = Some(text.to_owned());
    options
}

pub(super) fn set_text(text: &str) -> DocumentSessionEdit {
    DocumentSessionEdit::SetText {
        text: text.to_owned(),
    }
}

/// Inserts `text` after `pos` characters.
pub(super) fn insert_text(pos: usize, text: &str) -> DocumentSessionEdit {
    DocumentSessionEdit::SpliceText {
        pos,
        delete_len: 0,
        insert: text.to_owned(),
        encoding: TextSpliceEncoding::Unicode,
    }
}

pub(super) fn set_field(key: &str, value: &str) -> DocumentSessionEdit {
    DocumentSessionEdit::SetField {
        key: key.to_owned(),
        value: Some(value.to_owned()),
    }
}

/// A file with `byte_length` bytes, whose hash is `sha` 32 times.
pub(super) fn file(
    slot_id: &str,
    name: &str,
    mime_type: &str,
    byte_length: u64,
    sha: &str,
) -> DocumentAttachment {
    DocumentAttachment {
        slot_id: slot_id.to_owned(),
        name: name.to_owned(),
        mime_type: Some(mime_type.to_owned()),
        byte_length,
        content_sha256: sha.repeat(32),
    }
}

/// An update that a pull has stored, and that is not yet in the checkpoint.
pub(super) fn pulled_update(
    app_kind: &str,
    local_id: &str,
    id: &str,
    update: &[u8],
    at: &str,
) -> DocumentHistoryUpdate {
    DocumentHistoryUpdate {
        app_kind: app_kind.to_owned(),
        ..settled_note_update(SettledTailOrigin::Remote, id, local_id, update, at)
    }
}

pub(super) fn checkpoint(
    app_kind: &str,
    local_id: &str,
    history: &[u8],
    end_version_vector: &str,
    revision: &str,
) -> DocumentHistoryCheckpoint {
    DocumentHistoryCheckpoint {
        app_kind: app_kind.to_owned(),
        local_id: local_id.to_owned(),
        snapshot: encode_base64(history),
        end_version_vector: end_version_vector.to_owned(),
        revision: revision.to_owned(),
        updated_at: CREATED_AT.to_owned(),
    }
}
