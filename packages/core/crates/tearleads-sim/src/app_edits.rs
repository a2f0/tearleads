//! Local writes of an app device, made the way the app's editors make them:
//! through the engine's own commands, either stepping sync immediately or
//! leaving the queued update pending (`*_without_step`) for an explicit step.

use tearleads_engine::sync::document_write::random_uuid_v4;
use tearleads_proto::engine::v1 as pb;
use tearleads_proto::engine::v1::apply_document_session_edit_request::Operation;
use tearleads_proto::engine::v1::document_session_edit::Edit;

use crate::app_device::{APP_KIND, AppDevice};
use crate::app_rpc::rpc;
use crate::error::SimError;

impl AppDevice {
    /// Replaces the text of a document and steps sync immediately.
    ///
    /// # Errors
    /// Returns [`SimError`] if the document is missing or read-only.
    pub fn write_text(&mut self, local_id: &str, text: &str) -> Result<(), SimError> {
        self.write_text_without_step(local_id, text)?;
        self.step()
    }

    /// Replaces the text of a document in an editing session without stepping
    /// sync yet, leaving the committed update queued locally for a subsequent
    /// [`Self::sync_step`].
    ///
    /// # Errors
    /// Returns [`SimError`] if the document is missing or read-only.
    pub fn write_text_without_step(&mut self, local_id: &str, text: &str) -> Result<(), SimError> {
        let text = text.to_owned();
        self.edit_document_without_step(local_id, Edit::SetText(pb::SetTextSessionEdit { text }))
    }

    /// Applies one edit to a document in an editing session of its own, and
    /// commits it at once without stepping sync yet.
    ///
    /// # Errors
    /// Returns [`SimError`] if the document is missing or refuses the edit.
    pub fn edit_document_without_step(
        &mut self,
        local_id: &str,
        edit: Edit,
    ) -> Result<(), SimError> {
        self.in_session(local_id, |device, _| {
            let operation = Operation::EditOperation(pb::ApplySessionEditOperation {
                edit: Some(pb::DocumentSessionEdit { edit: Some(edit) }),
                commit_mode: pb::DocumentSessionCommitMode::Immediate.into(),
                user_id: Some(device.user.user_id.clone()),
                base_version: None,
            });
            device.call::<_, pb::ApplyDocumentSessionEditResponse>(
                rpc!(DocumentSession, ApplyDocumentSessionEdit),
                &pb::ApplyDocumentSessionEditRequest {
                    local_id: local_id.to_owned(),
                    operation: Some(operation),
                    encryption: None,
                },
            )
        })
        .map(|_| ())
    }

    /// Applies one edit to a document in an editing session of its own,
    /// commits it at once, and steps sync.
    ///
    /// # Errors
    /// Returns [`SimError`] if the document is missing or refuses the edit.
    pub fn edit_document(&mut self, local_id: &str, edit: Edit) -> Result<(), SimError> {
        self.edit_document_without_step(local_id, edit)?;
        self.step()
    }

    /// Opens an editing session for `work`, and closes it even if `work` fails.
    fn in_session<T>(
        &mut self,
        local_id: &str,
        work: impl FnOnce(&mut Self, pb::DocumentSessionSnapshot) -> Result<T, SimError>,
    ) -> Result<T, SimError> {
        let mut open = pb::OpenDocumentSessionRequest::default();
        local_id.clone_into(&mut open.local_id);
        open.runtime_peer_seed.clone_from(&self.peer_seed);
        open.user_id = Some(self.user.user_id.clone());
        open.app_kind = Some(APP_KIND.to_owned());
        let opened: pb::OpenDocumentSessionResponse =
            self.call(rpc!(DocumentSession, OpenDocumentSession), &open)?;
        let worked = opened
            .snapshot
            .ok_or_else(|| SimError::Internal(format!("no snapshot of {local_id}")))
            .and_then(|document| work(self, document));
        let closed = self.call::<_, pb::CloseDocumentSessionResponse>(
            rpc!(DocumentSession, CloseDocumentSession),
            &pb::CloseDocumentSessionRequest {
                local_id: local_id.to_owned(),
                discard_unsaved: false,
            },
        );
        let worked = worked?;
        closed.map(|_| worked)
    }

    /// Attaches a file to a document. As in `engineDocumentStoreOps.ts`, blob
    /// storage gets the bytes first, and the document then names them.
    ///
    /// # Errors
    /// Returns [`SimError`] if the document is missing or read-only.
    pub fn attach_file(
        &mut self,
        local_id: &str,
        name: &str,
        bytes: &[u8],
    ) -> Result<(), SimError> {
        let attachment = pb::DocumentAttachmentEditInput {
            slot_id: random_uuid_v4(&mut self.rng)?,
            name: name.to_owned(),
            mime_type: None,
            data: bytes.to_vec(),
        };
        self.edit_document(
            local_id,
            Edit::AddAttachments(pb::AddAttachmentsSessionEdit {
                attachments: vec![attachment],
                settle_deferred_initial_update: true,
            }),
        )
    }

    /// The bytes of an attached file, or `None` while the document does not
    /// name it or this device does not hold it.
    ///
    /// # Errors
    /// Returns [`SimError`] if the document is missing or a read is refused.
    pub fn read_file(&mut self, local_id: &str, name: &str) -> Result<Option<Vec<u8>>, SimError> {
        self.in_session(local_id, |device, document| {
            let mut files = document.attachments.iter();
            let Some(storage_key) = files
                .find(|file| file.name == name)
                .and_then(|file| file.storage_key.clone())
            else {
                return Ok(None);
            };
            let mut answer: pb::ReadBlobResponse = device.call(
                rpc!(Blob, ReadBlob),
                &pb::ReadBlobRequest {
                    storage_key,
                    encryption: None,
                },
            )?;
            Ok(answer.data.take())
        })
    }

    /// Renames a folder.
    ///
    /// # Errors
    /// Returns [`SimError`] if the folder is missing or read-only.
    pub fn rename_folder(&mut self, folder_id: &str, name: &str) -> Result<(), SimError> {
        let mut rename = pb::RenameContainerRequest::default();
        folder_id.clone_into(&mut rename.container_id);
        name.clone_into(&mut rename.name);
        rename.runtime_peer_seed.clone_from(&self.peer_seed);
        rename.user_id = Some(self.user.user_id.clone());
        let _: pb::RenameContainerResponse =
            self.call(rpc!(Container, RenameContainer), &rename)?;
        self.step()
    }
}
