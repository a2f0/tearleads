//! Local writes of an app device, made the way the app's editors make them:
//! through the engine's own commands, each followed by a sync step.

use tearleads_proto::engine::v1 as pb;
use tearleads_proto::engine::v1::apply_document_session_edit_request::Operation;
use tearleads_proto::engine::v1::document_session_edit::Edit;

use crate::app_device::{APP_KIND, AppDevice};
use crate::app_rpc::rpc;
use crate::error::SimError;

impl AppDevice {
    /// Replaces the text of a document.
    ///
    /// # Errors
    /// Returns [`SimError`] if the document is missing or read-only.
    pub fn write_text(&mut self, local_id: &str, text: &str) -> Result<(), SimError> {
        let text = text.to_owned();
        self.edit_document(local_id, Edit::SetText(pb::SetTextSessionEdit { text }))
    }

    /// Applies one edit to a document in an editing session of its own, and
    /// commits it at once.
    ///
    /// # Errors
    /// Returns [`SimError`] if the document is missing or refuses the edit.
    pub fn edit_document(&mut self, local_id: &str, edit: Edit) -> Result<(), SimError> {
        let user_id = Some(self.user.user_id.clone());
        let mut open = pb::OpenDocumentSessionRequest::default();
        local_id.clone_into(&mut open.local_id);
        open.runtime_peer_seed.clone_from(&self.peer_seed);
        open.user_id.clone_from(&user_id);
        open.app_kind = Some(APP_KIND.to_owned());
        let _: pb::OpenDocumentSessionResponse =
            self.call(rpc!(DocumentSession, OpenDocumentSession), &open)?;
        let operation = Operation::EditOperation(pb::ApplySessionEditOperation {
            edit: Some(pb::DocumentSessionEdit { edit: Some(edit) }),
            commit_mode: pb::DocumentSessionCommitMode::Immediate.into(),
            user_id,
        });
        let edited = self.call::<_, pb::ApplyDocumentSessionEditResponse>(
            rpc!(DocumentSession, ApplyDocumentSessionEdit),
            &pb::ApplyDocumentSessionEditRequest {
                local_id: local_id.to_owned(),
                operation: Some(operation),
                encryption: None,
            },
        );
        // A refused edit must not leave its session open.
        let closed = self.call::<_, pb::CloseDocumentSessionResponse>(
            rpc!(DocumentSession, CloseDocumentSession),
            &pb::CloseDocumentSessionRequest {
                local_id: local_id.to_owned(),
                discard_unsaved: false,
            },
        );
        edited?;
        closed?;
        self.step()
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
