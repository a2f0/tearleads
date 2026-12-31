//! Per-recipient scoped WebSocket invalidation hint emitters for [`SimServer`],
//! matching `packages/api/src/realtime/hintScoping.ts`.

use std::collections::BTreeSet;

use serde_json::{Value, json};

use crate::server_types::SimServer;

impl SimServer {
    /// Sends a serialized frame to every connected device of `user_id` that is
    /// not dropping hints.
    fn push_frame_to_user(&mut self, user_id: &str, frame: &Value) {
        let text = frame.to_string();
        for (device_id, session) in &mut self.ws_sessions {
            if !session.connected
                || session.user_id != user_id
                || self.faults.lost_hint_devices.contains(device_id)
            {
                continue;
            }
            session.outbound_frames.push_back(text.clone());
        }
    }

    /// Sends a per-recipient frame built from the subset of `candidate_containers`
    /// covered by each connected non-author device's declared container interest.
    fn push_frame_to_covering_devices<F>(
        &mut self,
        candidate_containers: &[String],
        author_device_id: &str,
        build_frame: F,
    ) where
        F: Fn(&[String]) -> Value,
    {
        let mut hints = Vec::new();
        for (device_id, session) in &self.ws_sessions {
            if !session.connected
                || device_id == author_device_id
                || self.faults.lost_hint_devices.contains(device_id)
            {
                continue;
            }
            let covered: Vec<String> = candidate_containers
                .iter()
                .filter(|id| self.is_covered(id, &session.declared_containers))
                .cloned()
                .collect();
            if !covered.is_empty() {
                hints.push((device_id.clone(), build_frame(&covered).to_string()));
            }
        }
        for (device_id, hint) in hints {
            if let Some(session) = self.ws_sessions.get_mut(&device_id) {
                session.outbound_frames.push_back(hint);
            }
        }
    }

    /// Hints every other connected device whose interest covers a folder of the
    /// document, naming only the folders it covers.
    pub(crate) fn hint_document_update(
        &mut self,
        document_id: &str,
        update_ids: &[String],
        author_device_id: &str,
    ) {
        let Some(linked) = self
            .documents
            .get(document_id)
            .map(|document| document.linked_container_ids.clone())
        else {
            return;
        };
        self.push_frame_to_covering_devices(&linked, author_device_id, |container_ids| {
            let mut hint = json!({
                "type": "document_update_created",
                "containerIds": container_ids,
                "documentId": document_id,
            });
            if let Some(fields) = hint.as_object_mut().filter(|_| !update_ids.is_empty()) {
                fields.insert("updateIds".to_owned(), json!(update_ids));
            }
            hint
        });
    }

    /// Hints connected peers about a document link, unlink, or purge mutation
    /// (`document_mutation_created`).
    pub fn hint_document_mutation(
        &mut self,
        document_id: &str,
        container_ids: &[String],
        event_type: &str,
        author_device_id: &str,
    ) {
        self.push_frame_to_covering_devices(container_ids, author_device_id, |covered| {
            json!({
                "type": "document_mutation_created",
                "containerIds": covered,
                "documentId": document_id,
                "eventType": event_type,
            })
        });
    }

    /// Hints connected peers about a container mutation (`container_mutation_created`),
    /// scoping each recipient's payload like `packages/api/src/realtime/hintScoping.ts`:
    /// omits `parentId` / `previousParentId` when uncovered, and downgrades to
    /// `container_children_changed` when the recipient covers only a parent.
    pub fn hint_container_mutation(
        &mut self,
        container_id: &str,
        event_type: &str,
        parent_id: Option<&str>,
        previous_parent_id: Option<&str>,
        updated_at: &str,
        author_device_id: &str,
    ) {
        let mut hints = Vec::new();
        for (device_id, session) in &self.ws_sessions {
            if !session.connected
                || device_id == author_device_id
                || self.faults.lost_hint_devices.contains(device_id)
            {
                continue;
            }
            if let Some(frame) = self.scope_container_mutation_frame(
                container_id,
                event_type,
                parent_id,
                previous_parent_id,
                updated_at,
                &session.declared_containers,
            ) {
                hints.push((device_id.clone(), frame.to_string()));
            }
        }
        for (device_id, hint) in hints {
            if let Some(session) = self.ws_sessions.get_mut(&device_id) {
                session.outbound_frames.push_back(hint);
            }
        }
    }

    fn scope_container_mutation_frame(
        &self,
        container_id: &str,
        event_type: &str,
        parent_id: Option<&str>,
        previous_parent_id: Option<&str>,
        updated_at: &str,
        interest: &BTreeSet<String>,
    ) -> Option<Value> {
        let parent_covered = parent_id.is_none_or(|pid| self.is_covered(pid, interest));
        let prev_covered = previous_parent_id.is_some_and(|pid| self.is_covered(pid, interest));
        let direct_hold = interest.contains(container_id)
            && self
                .containers
                .get(container_id)
                .is_some_and(|c| !c.revoked || event_type == "container.revoke");
        let container_covered = direct_hold || (parent_id.is_some() && parent_covered);
        if !container_covered {
            let mut parents: Vec<&str> = Vec::new();
            if let Some(pid) = parent_id.filter(|_| parent_covered) {
                parents.push(pid);
            }
            if let Some(prev) =
                previous_parent_id.filter(|prev| prev_covered && !parents.contains(prev))
            {
                parents.push(prev);
            }
            return (!parents.is_empty())
                .then(|| json!({ "type": "container_children_changed", "containerIds": parents }));
        }
        let mut frame = json!({
            "type": "container_mutation_created",
            "containerId": container_id,
            "eventType": event_type,
            "updatedAt": updated_at,
        });
        if let Some(obj) = frame.as_object_mut() {
            if parent_covered {
                obj.insert("parentId".to_owned(), json!(parent_id));
            }
            if prev_covered {
                obj.insert("previousParentId".to_owned(), json!(previous_parent_id));
            }
        }
        Some(frame)
    }

    fn hint_container_ids(&mut self, kind: &str, container_ids: &[String], author_device_id: &str) {
        self.push_frame_to_covering_devices(
            container_ids,
            author_device_id,
            |covered| json!({ "type": kind, "containerIds": covered }),
        );
    }

    /// Hints connected peers that direct children of `parent_ids` changed.
    pub fn hint_container_children_changed(
        &mut self,
        parent_ids: &[String],
        author_device_id: &str,
    ) {
        self.hint_container_ids("container_children_changed", parent_ids, author_device_id);
    }

    /// Hints connected peers that the ancestry/keying path of `container_ids` changed.
    pub fn hint_container_path_changed(
        &mut self,
        container_ids: &[String],
        author_device_id: &str,
    ) {
        self.hint_container_ids("container_path_changed", container_ids, author_device_id);
    }

    /// Hints every connected device of `user_id` that a root share arrived.
    pub fn hint_shared_with_you(&mut self, user_id: &str) {
        self.push_frame_to_user(
            user_id,
            &json!({ "type": "shared_with_you", "userId": user_id }),
        );
    }

    /// Hints every connected device of `user_id` that organization memberships changed.
    pub fn hint_organization_memberships_changed(&mut self, user_id: &str) {
        self.push_frame_to_user(
            user_id,
            &json!({ "type": "organization_memberships_changed", "userId": user_id }),
        );
    }

    /// Hints connected devices of `user_id` declaring `organization_id` that read-model
    /// access was revoked.
    pub fn hint_organization_read_model_access_revoked(
        &mut self,
        user_id: &str,
        organization_id: &str,
    ) {
        let frame = json!({
            "type": "organization_read_model_access_revoked",
            "organizationId": organization_id,
        })
        .to_string();
        for (device_id, session) in &mut self.ws_sessions {
            if session.connected
                && session.user_id == user_id
                && !self.faults.lost_hint_devices.contains(device_id)
                && session.declared_organization.as_deref() == Some(organization_id)
            {
                session.outbound_frames.push_back(frame.clone());
            }
        }
    }

    /// Hints connected devices of `user_id`, any co-member in `recipient_user_ids`,
    /// or any peer covering `container_ids` that `user_id` opened a newer key epoch
    /// (matching `packages/api/src/realtime/hintScoping.ts`).
    pub fn hint_user_key_epoch_changed(
        &mut self,
        user_id: &str,
        key_epoch: u32,
        recipient_user_ids: &[&str],
        container_ids: &[String],
    ) {
        let frame = json!({
            "type": "user_key_epoch_changed",
            "userId": user_id,
            "keyEpoch": key_epoch,
        })
        .to_string();
        let targets: Vec<String> = self
            .ws_sessions
            .iter()
            .filter(|&(device_id, session)| {
                session.connected
                    && !self.faults.lost_hint_devices.contains(device_id)
                    && (session.user_id == user_id
                        || recipient_user_ids.contains(&session.user_id.as_str())
                        || container_ids
                            .iter()
                            .any(|cid| self.is_covered(cid, &session.declared_containers)))
            })
            .map(|(device_id, _)| device_id.clone())
            .collect();
        for device_id in targets {
            if let Some(session) = self.ws_sessions.get_mut(&device_id) {
                session.outbound_frames.push_back(frame.clone());
            }
        }
    }
}
