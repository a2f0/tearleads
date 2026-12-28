//! Client-initiated mutation RPCs (`create_folder`, `create_note`, `move_folder`,
//! `move_document`, `share_folder`, `revoke_folder_access`, `remove_device`) for
//! [`AppDevice`] and [`AppWorld`].

#[cfg(test)]
use tearleads_client::ports::{SqlQuery, SqlValue, StoragePort as _};
use tearleads_client::repos::documents::get_document;
use tearleads_client::repos::incidents::list_security_incidents;
use tearleads_engine::sync::document_write::random_uuid_v4;
use tearleads_proto::engine::v1 as pb;

use crate::app_device::{APP_KIND, AppDevice};
use crate::app_rpc::rpc;
use crate::app_world::AppWorld;
use crate::error::SimError;

impl AppDevice {
    /// Returns the authenticated user ID of this device.
    #[must_use]
    pub fn user_id(&self) -> &str {
        &self.user.user_id
    }

    /// Returns this device's enrolled device UUID.
    ///
    /// # Errors
    /// Returns [`SimError`] if the app is closed or not enrolled.
    pub fn device_id(&mut self) -> Result<String, SimError> {
        Ok(self.enrollment()?.device_id)
    }

    /// Drains remote workflow results observed since the previous drain.
    pub fn take_remote_workflow_results(&mut self) -> Vec<pb::RemoteWorkflowResult> {
        std::mem::take(&mut self.remote_workflow_results)
    }

    /// Returns the number of recorded `security_incidents` in this device's SQLite DB.
    ///
    /// # Errors
    /// Returns [`SimError`] if the app is closed or SQLite fails.
    pub fn security_incident_count(&mut self) -> Result<usize, SimError> {
        let db = self.database()?;
        Ok(list_security_incidents(db, 100)?.len())
    }

    /// Makes the stored copy of a folder's name unreadable, as a damaged file does.
    #[cfg(test)]
    pub(crate) fn damage_folder_name(&mut self, folder_id: &str) -> Result<(), SimError> {
        let damaged = self.database()?.exec(&SqlQuery {
            sql: "UPDATE document_history_checkpoints SET snapshot = 'AAAA'
                  WHERE app_kind = 'container-metadata' AND local_id = ?1"
                .to_owned(),
            bindings: vec![SqlValue::Text(folder_id.to_owned())],
        })?;
        assert_eq!(damaged.rows_affected, 1, "{folder_id} has a stored name");
        Ok(())
    }

    /// Looks up the owning organization of `container_id` from local SQLite, falling
    /// back to this device's personal organization.
    fn container_org_id(&mut self, container_id: &str) -> Result<String, SimError> {
        let got: pb::GetContainerResponse = self.call(
            rpc!(Container, GetContainer),
            &pb::GetContainerRequest {
                id: container_id.to_owned(),
            },
        )?;
        Ok(got
            .container
            .map_or_else(|| self.user.organization_id.clone(), |c| c.organization_id))
    }

    /// Builds enrolled-device `SyncAuthorCredentials` scoped to `organization_id`.
    fn enrolled_author(
        &mut self,
        organization_id: &str,
    ) -> Result<pb::SyncAuthorCredentials, SimError> {
        let device_id = self.enrollment()?.device_id;
        let mut author = pb::SyncAuthorCredentials::default();
        organization_id.clone_into(&mut author.organization_id);
        author.signer_user_id.clone_from(&self.user.user_id);
        author.signer_device_id = Some(device_id);
        author.use_enrolled_device_signer = true;
        Ok(author)
    }

    /// Creates a child folder under `parent_id` via `CreateChildContainer` and steps sync.
    ///
    /// # Errors
    /// Returns [`SimError`] if the engine refuses the create or sync step.
    pub fn create_folder(&mut self, parent_id: &str, name: &str) -> Result<String, SimError> {
        let org_id = self.container_org_id(parent_id)?;
        let container_id = random_uuid_v4(&mut self.rng)?;
        let mut req = pb::CreateChildContainerRequest::default();
        parent_id.clone_into(&mut req.parent_id);
        req.organization_id = Some(org_id);
        name.clone_into(&mut req.name);
        req.container_id = Some(container_id.clone());
        req.defer_remote_sync = false;
        req.runtime_peer_seed.clone_from(&self.peer_seed);
        req.user_id = Some(self.user.user_id.clone());
        let _: pb::CreateChildContainerResponse =
            self.call(rpc!(Container, CreateChildContainer), &req)?;
        self.step()?;
        Ok(container_id)
    }

    /// Creates a new note in `folder_id` via `SaveDocument` and steps sync.
    /// Returns the note's `local_id`.
    ///
    /// # Errors
    /// Returns [`SimError`] if the engine refuses the save or sync step.
    pub fn create_note(&mut self, folder_id: &str, text: &str) -> Result<String, SimError> {
        let org_id = self.container_org_id(folder_id)?;
        let local_id = random_uuid_v4(&mut self.rng)?;
        let mut req = pb::SaveDocumentRequest::default();
        req.local_id.clone_from(&local_id);
        req.container_id = Some(folder_id.to_owned());
        req.organization_id = Some(org_id);
        req.document_kind = Some("note".to_owned());
        req.text = Some(text.to_owned());
        req.runtime_peer_seed.clone_from(&self.peer_seed);
        req.user_id = Some(self.user.user_id.clone());
        let _: pb::SaveDocumentResponse = self.call(rpc!(Document, SaveDocument), &req)?;
        self.step()?;
        Ok(local_id)
    }

    /// Returns the server `document_id` assigned to `local_id`, once created remotely.
    ///
    /// # Errors
    /// Returns [`SimError`] if the app is closed or SQLite fails.
    pub fn server_document_id(&mut self, local_id: &str) -> Result<Option<String>, SimError> {
        let db = self.database()?;
        Ok(get_document(db, APP_KIND, local_id)?.and_then(|d| d.document_id))
    }

    /// Moves `container_id` under `target_parent_id` via `MoveContainer` and steps sync.
    ///
    /// # Errors
    /// Returns [`SimError`] if the move or sync step fails.
    pub fn move_folder(
        &mut self,
        container_id: &str,
        target_parent_id: &str,
    ) -> Result<(), SimError> {
        let _: pb::MoveContainerResponse = self.call(
            rpc!(Container, MoveContainer),
            &pb::MoveContainerRequest {
                container_id: container_id.to_owned(),
                target_parent_id: target_parent_id.to_owned(),
            },
        )?;
        self.step()
    }

    /// Moves a document from `source_container_id` to `target_container_id` via
    /// `RelinkDocument` and steps sync.
    ///
    /// # Errors
    /// Returns [`SimError`] if relinking or stepping sync fails.
    pub fn move_document(
        &mut self,
        local_id: &str,
        source_container_id: &str,
        target_container_id: &str,
    ) -> Result<(), SimError> {
        let _: pb::RelinkDocumentResponse = self.call(
            rpc!(Document, RelinkDocument),
            &pb::RelinkDocumentRequest {
                local_id: Some(local_id.to_owned()),
                source_container_id: Some(source_container_id.to_owned()),
                target_container_id: Some(target_container_id.to_owned()),
                ..pb::RelinkDocumentRequest::default()
            },
        )?;
        self.step()
    }

    /// Starts a remote `Share` workflow granting `target_user_id` access at
    /// `access_level` (`"read"`, `"write"`, or `"admin"`) on `container_id`.
    ///
    /// # Errors
    /// Returns [`SimError`] if the engine rejects the workflow start.
    pub fn share_folder(
        &mut self,
        container_id: &str,
        target_user_id: &str,
        access_level: &str,
    ) -> Result<(), SimError> {
        self.start_container_grant_mutation(
            pb::RemoteContainerMutationOperation::Share,
            container_id,
            target_user_id,
            Some(access_level),
        )
    }

    /// Starts a remote `Revoke` workflow removing `target_user_id`'s direct grant
    /// on `container_id`.
    ///
    /// # Errors
    /// Returns [`SimError`] if the engine rejects the workflow start.
    pub fn revoke_folder_access(
        &mut self,
        container_id: &str,
        target_user_id: &str,
    ) -> Result<(), SimError> {
        self.start_container_grant_mutation(
            pb::RemoteContainerMutationOperation::Revoke,
            container_id,
            target_user_id,
            None,
        )
    }

    fn start_container_grant_mutation(
        &mut self,
        operation: pb::RemoteContainerMutationOperation,
        container_id: &str,
        target_user_id: &str,
        access_level: Option<&str>,
    ) -> Result<(), SimError> {
        let org_id = self.container_org_id(container_id)?;
        let author = self.enrolled_author(&org_id)?;
        let mut req = pb::RemoteContainerMutationRequest::default();
        req.operation = operation.into();
        req.author = Some(author);
        req.container_id = Some(container_id.to_owned());
        req.subject_id = Some(target_user_id.to_owned());
        req.access_level = access_level.map(str::to_owned);
        let _ = self.sync_call(rpc!(RemoteWorkflow, RemoteContainerMutation), &req)?;
        Ok(())
    }

    /// Returns parsed JSON bodies of currently held HTTP requests on this device.
    #[cfg(test)]
    pub(crate) fn held_http_bodies(&self) -> Vec<serde_json::Value> {
        self.network
            .held_request_bodies()
            .into_iter()
            .map(|raw| serde_json::from_slice(&raw).unwrap_or(serde_json::Value::Null))
            .collect()
    }

    /// Starts a remote `RemoveDevice` auth workflow removing `target_device_id`
    /// (including inline personal-organization key rotation).
    ///
    /// # Errors
    /// Returns [`SimError`] if the engine rejects the workflow start.
    pub fn remove_device(&mut self, target_device_id: &str) -> Result<(), SimError> {
        let mut actor = pb::RemoteDeviceActor::default();
        actor.kind = pb::RemoteDeviceActorKind::EnrolledDevice.into();
        let mut req = pb::RemoteAuthWorkflowRequest::default();
        req.operation = pb::RemoteAuthWorkflowOperation::RemoveDevice.into();
        req.user_id = Some(self.user.user_id.clone());
        req.organization_id = Some(self.user.organization_id.clone());
        req.signing_public_key = Some(self.user.root_keys.signing_public_key.clone());
        req.recovery_public_key = Some(self.user.root_keys.recovery_public_key.clone());
        req.target_device_id = Some(target_device_id.to_owned());
        req.actor = Some(actor);
        let _ = self.sync_call(rpc!(RemoteWorkflow, RemoteAuthWorkflow), &req)?;
        Ok(())
    }
}

impl AppWorld {
    /// Returns the primary user's seeded personal root folder ID.
    ///
    /// # Errors
    /// Returns [`SimError`] if no root folder was seeded.
    pub fn root_folder_id(&self) -> Result<String, SimError> {
        self.folders
            .first()
            .map(|f| f.id.clone())
            .ok_or_else(|| SimError::Internal("world has no root folder".to_owned()))
    }

    /// Delivers at most one pending arrival to `device_name`, advancing simulated
    /// time by 1 ms when an arrival was delivered.
    ///
    /// # Errors
    /// Returns [`SimError`] if the device is unknown or delivery fails.
    pub fn deliver_one_step(&mut self, device_name: &str) -> Result<bool, SimError> {
        let delivered = self.device(device_name)?.deliver_next()?;
        if delivered {
            self.clock.advance(1);
        }
        Ok(delivered)
    }
}
